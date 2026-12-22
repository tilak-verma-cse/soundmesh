"""Black-box acceptance tests for SyncRoom & WebSocket synchronization contracts."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from backend import config
from backend import main as app_main
from backend.audio_cache import AudioCache
from backend.auth_service import AuthService
from backend.db import Database
from backend.models import Track
from backend.room_manager import RoomManager
from backend.sync_room import SyncRoom


class LockCheckingWebSocket:
    """Fake WebSocket that detects concurrent unserialized send_json calls."""

    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []
        self.in_flight = 0
        self.max_in_flight = 0
        self.closed = False

    async def send_json(self, data: dict[str, Any]) -> None:
        self.in_flight += 1
        self.max_in_flight = max(self.max_in_flight, self.in_flight)
        try:
            await asyncio.sleep(0.01)
            self.sent.append(data)
        finally:
            self.in_flight -= 1

    async def close(self, code: int = 1000, reason: str = "") -> None:
        self.closed = True


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


def _make_track(vid: str = "accTrack001", duration: float = 180.0, source: str = "youtube") -> Track:
    return Track(
        video_id=vid,
        title=f"Acceptance {vid}",
        artist="Tester",
        duration_sec=duration,
        source=source,  # type: ignore[arg-type]
    )


@pytest.mark.anyio
async def test_acceptance_send_pong_concurrency_under_conn_lock(tmp_path: Path) -> None:
    room = SyncRoom(audio_cache=AudioCache(cache_dir=tmp_path), room_code="PONGACC")
    ws = LockCheckingWebSocket()
    await room.register_speaker("sp1", ws, "Desk", "desktop", user_id="u1")  # type: ignore[arg-type]
    ws.sent.clear()

    # Interleave multiple broadcasts and send_pong calls concurrently on the same speaker WS
    results = await asyncio.gather(
        room.broadcast_room_state(),
        room.send_pong("sp1", ws, {"type": "sync_ping", "seq": 1, "t0": 100.0}),  # type: ignore[arg-type]
        room.broadcast_playback(),
        room.send_pong("sp1", ws, {"type": "sync_ping", "seq": 2, "t0": 200.5}),  # type: ignore[arg-type]
        room.send_pong("sp1", ws, {"type": "sync_ping", "seq": "bad", "t0": float("inf")}),  # type: ignore[arg-type]
    )
    assert all(r is True for r in (results[1], results[3], results[4]))
    assert ws.max_in_flight == 1

    pongs = [m for m in ws.sent if m.get("type") == "sync_pong"]
    assert len(pongs) == 3
    for p in pongs:
        assert p["t1"] <= p["t2"]
    assert (pongs[0]["seq"], pongs[0]["t0"]) == (1, 100.0)
    assert (pongs[1]["seq"], pongs[1]["t0"]) == (2, 200.5)
    assert (pongs[2]["seq"], pongs[2]["t0"]) == (0, 0.0)

    # Stale socket is rejected cleanly
    assert await room.send_pong("sp1", LockCheckingWebSocket(), {"seq": 3, "t0": 1.0}) is False  # type: ignore[arg-type]


@pytest.mark.anyio
async def test_acceptance_nan_inf_resilience_across_room_mutations(tmp_path: Path) -> None:
    room = SyncRoom(audio_cache=AudioCache(cache_dir=tmp_path), owner_user_id="u_host")
    ws = LockCheckingWebSocket()
    await room.register_speaker(
        "host",
        ws,  # type: ignore[arg-type]
        "Host",
        "desktop",
        user_id="u_host",
        offset_ms=float("nan"),
    )
    st = room.speakers["host"].state
    assert st.offset_ms == 0.0

    await room.update_speaker(
        "host",
        "host",
        {
            "volume": float("nan"),
            "offset_ms": float("-inf"),
            "pos_x": float("inf"),
            "pos_y": "invalid",
            "eq_bands": [0.0, float("inf"), 1.0, 2.0, 3.0],
        },
    )
    assert st.volume == 1.0
    assert st.offset_ms == 0.0
    assert st.pos_x == 0.0
    assert st.pos_y == 0.0
    assert st.eq_bands == [0.0, 0.0, 0.0, 0.0, 0.0]

    await room.update_telemetry("host", float("inf"), float("nan"), "syncing")
    assert st.rtt_ms == 0.0
    assert st.drift_ms == 0.0
    assert st.sync_status == "syncing"

    room.playback.audio_ready = True
    room.playback.anchor_position_sec = 25.0
    await room.seek("host", float("nan"))
    await room.seek("host", float("-inf"))
    assert room.playback.anchor_position_sec == 25.0

    await room.set_master_volume("host", volume=float("inf"))
    assert room.master_volume == 1.0

    # Snapshot must remain strictly JSON-compliant (no NaN/Inf)
    encoded = json.dumps(room.build_snapshot(), allow_nan=False)
    assert '"room_code"' in encoded


@pytest.mark.anyio
async def test_acceptance_45s_circuit_breaker_sync_notice_and_recovery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert config.YTDLP_CIRCUIT_BREAKER_MS == pytest.approx(45_000.0)
    cache = AudioCache(cache_dir=tmp_path)
    ensure_calls: list[str] = []

    async def _fail_ensure(video_id: str) -> dict[str, Any]:
        ensure_calls.append(video_id)
        raise RuntimeError("429 Too Many Requests")

    monkeypatch.setattr(cache, "ensure_track", _fail_ensure)
    monkeypatch.setattr(cache, "prefetch", lambda *args, **kwargs: None)

    room = SyncRoom(audio_cache=cache, room_code="BRKACC")
    ws = LockCheckingWebSocket()
    await room.register_speaker("host", ws, "Host", "desktop", is_host=True)  # type: ignore[arg-type]

    room.queue.append(_make_track("ytFail00001", 210.0))
    room.queue.append(_make_track("ytSkip00002", 200.0))
    room.queue.append(_make_track("ytHeal00003", 190.0))

    ws.sent.clear()
    await room.play_queue_index(0)
    if room._load_task is not None:
        await room._load_task

    now = config.server_now_ms()
    assert room.playback.use_yt_iframe is True
    assert room.playback.fallback_reason != ""
    assert now < room._ytdlp_blocked_until <= now + 50_000.0
    notices = [m for m in ws.sent if m.get("type") == "sync_notice"]
    assert len(notices) == 1
    assert notices[0]["code"] == "yt_iframe_fallback"
    assert notices[0]["level"] == "warning"
    assert notices[0]["video_id"] == "ytFail00001"

    # While circuit breaker is open, second track skips ensure_track immediately
    await room.play_queue_index(1)
    if room._load_task is not None:
        await room._load_task
    assert ensure_calls == ["ytFail00001"]
    assert room.playback.use_yt_iframe is True

    # Expire circuit breaker and verify recovery clears fallback_reason
    room._ytdlp_blocked_until = config.server_now_ms() - 5.0

    async def _ok_ensure(video_id: str) -> dict[str, Any]:
        ensure_calls.append(video_id)
        return {
            "video_id": video_id,
            "path": tmp_path / f"{video_id}.m4a",
            "mime_type": "audio/mp4",
            "duration_sec": 190.0,
        }

    monkeypatch.setattr(cache, "ensure_track", _ok_ensure)
    await room.play_queue_index(2)
    if room._load_task is not None:
        await room._load_task

    assert ensure_calls == ["ytFail00001", "ytHeal00003"]
    assert room.playback.use_yt_iframe is False
    assert room.playback.fallback_reason == ""
    assert room.playback.audio_url == "/api/audio/ytHeal00003"


@pytest.mark.anyio
async def test_acceptance_target_speaker_isolation_and_track_ready_backfill(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = AudioCache(cache_dir=tmp_path)

    async def _local_ensure(video_id: str) -> dict[str, Any]:
        return {
            "video_id": video_id,
            "path": tmp_path / f"{video_id}.mp3",
            "mime_type": "audio/mpeg",
            "duration_sec": 0.0,
        }

    monkeypatch.setattr(cache, "ensure_track", _local_ensure)

    room = SyncRoom(audio_cache=cache, owner_user_id="u_host")
    ws_host = LockCheckingWebSocket()
    ws_sp2 = LockCheckingWebSocket()
    await room.register_speaker("host", ws_host, "Host", "desktop", user_id="u_host")  # type: ignore[arg-type]
    await room.register_speaker("sp2", ws_sp2, "Phone", "mobile", user_id="u_2")  # type: ignore[arg-type]
    await room.update_speaker("host", "host", {"audio_unlocked": True})
    await room.update_speaker("sp2", "sp2", {"audio_unlocked": True})

    # Calibration target_speaker_id isolation
    await room.set_calibration("host", True, target_speaker_id="sp2")
    assert room.calibration.active is True
    assert room.calibration.target_speaker_id == "sp2"

    # Non-leader cannot hijack calibration target
    await room.set_calibration("sp2", True, target_speaker_id="host")
    assert room.calibration.target_speaker_id == "sp2"

    # Unknown target speaker falls back to None
    await room.set_calibration("host", True, target_speaker_id="unknown_99")
    assert room.calibration.active is True
    assert room.calibration.target_speaker_id is None

    # Starting a track clears calibration & target_speaker_id
    room.queue.append(_make_track("local_acc01", duration=0.0, source="local"))
    await room.set_calibration("host", True, target_speaker_id="sp2")
    await room.play_queue_index(0)
    await asyncio.sleep(0.05)
    assert room.calibration.active is False
    assert room.calibration.target_speaker_id is None

    gen = room.playback.generation
    assert room.playback.status == "loading"
    assert room.playback.audio_duration_sec == 0.0

    # Stale generation and invalid duration ignored
    room.mark_track_ready("host", gen - 1, duration_sec=210.0)
    room.mark_track_ready("host", gen, duration_sec=float("nan"))
    room.mark_track_ready("host", gen, duration_sec=0.2)
    assert room.playback.audio_duration_sec == 0.0

    # Speakers ready -> playing, then late-decoding client backfills duration & triggers playback_update
    room.mark_track_ready("host", gen)
    room.mark_track_ready("sp2", gen)
    await asyncio.sleep(0.05)
    assert room.playback.status == "playing"

    ws_host.sent.clear()
    room.mark_track_ready("sp2", gen, duration_sec=212.5)
    await asyncio.sleep(0.02)
    assert room.playback.audio_duration_sec == pytest.approx(212.5)
    assert room.playback.track is not None
    assert room.playback.track.duration_sec == pytest.approx(212.5)
    assert any(
        m.get("type") == "playback_update" and m["playback"]["audio_duration_sec"] == pytest.approx(212.5)
        for m in ws_host.sent
    )


def test_acceptance_ws_e2e_sync_pong_calibration_and_resilience(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = Database(db_path=tmp_path / "acc_ws.db")
    auth = AuthService(db=db)
    cache = AudioCache(cache_dir=tmp_path / "cache")
    rm = RoomManager(db=db, audio_cache=cache)
    monkeypatch.setattr(app_main, "db", db)
    monkeypatch.setattr(app_main, "auth_service", auth)
    monkeypatch.setattr(app_main, "audio_cache", cache)
    monkeypatch.setattr(app_main, "room_manager", rm)

    try:
        with TestClient(app_main.app) as client:
            client.post("/api/auth/guest", json={"name": "Leader"})
            code = client.post(
                "/api/rooms", json={"name": "Acceptance Room", "is_public": True}
            ).json()["room"]["code"]

            with client.websocket_connect(
                f"/ws/{code}?client_id=ldr_1&name=LeaderPC"
            ) as ws1:
                assert ws1.receive_json()["type"] == "welcome"
                assert ws1.receive_json()["type"] == "room_state"

                with client.websocket_connect(
                    f"/ws/{code}?client_id=spk_2&name=SpeakerTwo"
                ) as ws2:
                    assert ws2.receive_json()["type"] == "welcome"
                    assert ws1.receive_json()["type"] == "room_state"
                    assert ws2.receive_json()["type"] == "room_state"

                    # Malformed numeric inputs do not break subsequent sync_ping / set_calibration
                    ws1.send_text('{"type":"telemetry","rtt_ms":NaN,"drift_ms":Infinity,"sync_status":"locked"}')
                    ws1.send_json({"type": "set_calibration", "active": True, "target_speaker_id": "spk_2"})
                    cal_state = None
                    for _ in range(5):
                        msg = ws2.receive_json()
                        if msg.get("type") == "room_state" and msg["state"]["calibration"]["active"]:
                            cal_state = msg["state"]["calibration"]
                            break
                    assert cal_state is not None
                    assert cal_state["target_speaker_id"] == "spk_2"

                    ws2.send_json({"type": "sync_ping", "seq": 11, "t0": 777.0})
                    while True:
                        m = ws2.receive_json()
                        if m.get("type") == "sync_pong":
                            assert m["seq"] == 11
                            assert m["t0"] == 777.0
                            assert m["t1"] <= m["t2"]
                            break
    finally:
        db.close()
