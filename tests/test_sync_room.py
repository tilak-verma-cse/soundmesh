"""Unit tests for SyncRoom authoritative playback, queue, ready-barrier, and speaker state."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from backend.audio_cache import AudioCache
from backend.config import server_now_ms
from backend.models import Track
from backend.sync_room import SyncRoom


class FakeWebSocket:
    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []

    async def send_json(self, data: dict[str, Any]) -> None:
        self.sent.append(data)


def make_track(vid: str = "dQw4w9WgXcQ", duration: float = 180.0) -> Track:
    return Track(
        video_id=vid,
        title=f"Track {vid}",
        artist="Test Artist",
        duration_sec=duration,
        thumbnail="",
    )


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


@pytest.mark.anyio
async def test_playback_position_math(tmp_path: Path) -> None:
    room = SyncRoom(audio_cache=AudioCache(cache_dir=tmp_path))
    pb = room.playback
    pb.status = "playing"
    pb.anchor_position_sec = 10.0
    pb.anchor_server_ms = 5000.0
    pb.playback_rate = 1.0

    assert room.get_current_position_sec(now_ms=4800.0) == pytest.approx(10.0)
    assert room.get_current_position_sec(now_ms=7500.0) == pytest.approx(12.5)

    pb.status = "paused"
    assert room.get_current_position_sec(now_ms=15000.0) == pytest.approx(10.0)


@pytest.mark.anyio
async def test_speaker_registration_update_and_auto_stereo(tmp_path: Path) -> None:
    room = SyncRoom(audio_cache=AudioCache(cache_dir=tmp_path), owner_user_id="u_host")
    ws1, ws2, ws3 = FakeWebSocket(), FakeWebSocket(), FakeWebSocket()

    await room.register_speaker("host1", ws1, "Host PC", "desktop", user_id="u_host")  # type: ignore[arg-type]
    await room.register_speaker("sp2", ws2, "Phone A", "mobile", user_id="u_2")  # type: ignore[arg-type]
    await room.register_speaker("sp3", ws3, "Phone B", "mobile", user_id="u_3")  # type: ignore[arg-type]

    assert ws1.sent[0]["type"] == "welcome"
    assert ws1.sent[0]["is_leader"] is True
    assert ws2.sent[0]["is_leader"] is False

    await room.update_speaker("sp2", "sp2", {"offset_ms": 999, "volume": 1.8, "audio_unlocked": True})
    assert room.speakers["sp2"].state.offset_ms == 500.0
    assert room.speakers["sp2"].state.volume == 1.0
    assert room.speakers["sp2"].state.sync_status == "idle"

    await room.auto_assign_stereo("host1")
    assert room.speakers["host1"].state.role == "left"
    assert room.speakers["sp2"].state.role == "right"
    assert room.speakers["sp3"].state.role == "mono"


@pytest.mark.anyio
async def test_guest_control_enforcement(tmp_path: Path) -> None:
    room = SyncRoom(audio_cache=AudioCache(cache_dir=tmp_path), owner_user_id="u_host")
    ws_host, ws_guest = FakeWebSocket(), FakeWebSocket()
    await room.register_speaker("host", ws_host, "Host", "desktop", user_id="u_host")  # type: ignore[arg-type]
    await room.register_speaker("guest", ws_guest, "Guest", "mobile", user_id="u_guest")  # type: ignore[arg-type]

    # Leader Mode is strict by default
    assert room.allow_guest_control is False
    assert room.can_control_room("guest") is False

    await room.add_to_queue("guest", [make_track("track_aaaa1")], play_if_idle=False)
    assert len(room.queue) == 0
    await room.update_speaker("guest", "host", {"muted": True})
    assert room.speakers["host"].state.muted is False

    # Non-leader CAN update its own local offset/role/mute
    await room.update_speaker("guest", "guest", {"offset_ms": -45, "role": "right", "muted": True})
    assert room.speakers["guest"].state.offset_ms == -45
    assert room.speakers["guest"].state.role == "right"
    assert room.speakers["guest"].state.muted is True


@pytest.mark.anyio
async def test_ready_barrier_queue_transport_and_calibration(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cache = AudioCache(cache_dir=tmp_path)
    room = SyncRoom(audio_cache=cache, owner_user_id="u_host")

    async def fake_ensure_track(video_id: str) -> dict[str, Any]:
        return {
            "video_id": video_id,
            "path": tmp_path / f"{video_id}.m4a",
            "mime_type": "audio/mp4",
            "duration_sec": 200.0,
        }

    monkeypatch.setattr(cache, "ensure_track", fake_ensure_track)

    ws_host, ws_guest = FakeWebSocket(), FakeWebSocket()
    await room.register_speaker("host", ws_host, "Host", "desktop", user_id="u_host")  # type: ignore[arg-type]
    await room.register_speaker("guest", ws_guest, "Phone", "mobile", user_id="u_guest")  # type: ignore[arg-type]
    await room.update_speaker("host", "host", {"audio_unlocked": True})
    await room.update_speaker("guest", "guest", {"audio_unlocked": True})

    t1 = make_track("vid00000001", 200.0)
    t2 = make_track("vid00000002", 210.0)
    await room.add_to_queue("host", [t1, t2], play_if_idle=True)

    await asyncio.sleep(0.05)
    gen = room.playback.generation
    assert room.playback.audio_ready is True
    assert room.playback.status == "loading"

    room.mark_track_ready("host", gen)
    room.mark_track_ready("guest", gen)
    await asyncio.sleep(0.05)

    assert room.playback.status == "playing"
    assert room.playback.anchor_server_ms > server_now_ms() - 500

    await room.pause("host")
    assert room.playback.status == "paused"

    await room.seek("host", 42.0)
    assert room.playback.anchor_position_sec == pytest.approx(42.0)

    await room.resume("host")
    assert room.playback.status == "playing"

    prev_gen = room.playback.generation
    await room.force_resync("host")
    assert room.playback.generation == prev_gen + 1

    await room.set_calibration("host", True)
    assert room.calibration.active is True
    assert room.playback.status == "paused"

    await room.set_repeat("host", "one")
    await room.next_track("host", auto=True)
    await asyncio.sleep(0.05)
    assert room.playback.queue_index == 0

    await room.move_queue_item("host", 0, 1)
    assert room.playback.queue_index == 1

    await room.clear_queue("host")
    assert len(room.queue) == 0
    assert room.playback.status == "stopped"


@pytest.mark.anyio
async def test_yt_iframe_circuit_breaker_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When yt-dlp fails on YouTube tracks, SyncRoom falls back to use_yt_iframe & opens circuit breaker."""
    import asyncio
    from backend.audio_cache import AudioCache
    from backend.config import server_now_ms
    from backend.models import Track
    from backend.sync_room import SyncRoom

    class _FakeWS:
        async def send_json(self, payload: dict) -> None:
            return None

    cache = AudioCache(cache_dir=tmp_path)

    async def _fail_ensure(*args, **kwargs):
        raise RuntimeError("Failed to extract any player response")

    monkeypatch.setattr(cache, "ensure_track", _fail_ensure)
    monkeypatch.setattr(cache, "prefetch", lambda *args, **kwargs: None)

    room = SyncRoom(audio_cache=cache, room_code="FALLBK")
    await room.register_speaker("host", _FakeWS(), "Host", "desktop", is_host=True)  # type: ignore[arg-type]
    room.queue.append(Track(video_id="jTAvdBi2jz4", title="Blocked Song", artist="Artist", duration_sec=210.0))
    room.queue.append(Track(video_id="gkc6NcgVCNk", title="Second Song", artist="Artist", duration_sec=200.0))

    await room.play_queue_index(0)
    if room._load_task is not None:
        await room._load_task

    assert room.playback.use_yt_iframe is True
    assert room.playback.audio_ready is True
    assert room.playback.audio_url == "yt:jTAvdBi2jz4"
    assert room.playback.status == "playing"
    assert room._ytdlp_blocked_until > server_now_ms()

    # Second track skips blocked yt-dlp immediately without calling ensure_track again
    called_second = False

    async def _fail_if_called(*args, **kwargs):
        nonlocal called_second
        called_second = True
        raise RuntimeError("should not run while circuit breaker is open")

    monkeypatch.setattr(cache, "ensure_track", _fail_if_called)
    await room.play_queue_index(1)
    if room._load_task is not None:
        await room._load_task

    assert called_second is False
    assert room.playback.use_yt_iframe is True
    assert room.playback.audio_url == "yt:gkc6NcgVCNk"
    assert room.playback.status == "playing"


@pytest.mark.anyio
async def test_stale_speaker_pruned_and_remove_speaker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Disconnected/silent speakers are pruned automatically, and DJ can remove stale speakers."""
    from backend import sync_room as sr_mod

    class _ClosableWS(FakeWebSocket):
        def __init__(self) -> None:
            super().__init__()
            self.closed = False

        async def close(self, code: int = 1000, reason: str = "") -> None:
            self.closed = True

    room = SyncRoom(audio_cache=AudioCache(cache_dir=tmp_path), room_code="PRUNE1")
    ws_dj = _ClosableWS()
    ws_ghost = _ClosableWS()
    ws_kick = _ClosableWS()

    await room.register_speaker("dj", ws_dj, "DJ", "desktop", user_id="u_dj", is_host=True)  # type: ignore[arg-type]
    await room.register_speaker("ghost", ws_ghost, "Ghost", "mobile", user_id="u_ghost")  # type: ignore[arg-type]
    await room.register_speaker("kickme", ws_kick, "Old Phone", "mobile", user_id="u_kick")  # type: ignore[arg-type]

    # DJ kicks Old Phone explicitly
    assert await room.remove_speaker("dj", "kickme") is True
    assert "kickme" not in room.speakers
    assert ws_kick.closed is True

    # Simulate Ghost missing heartbeats beyond stale timeout
    room.speakers["ghost"].last_seen_ms = server_now_ms() - 60000.0
    room.touch_speaker("dj")
    monkeypatch.setattr(sr_mod, "SPEAKER_STALE_TIMEOUT_MS", 22000.0)
    await room._prune_stale_speakers()
    assert "ghost" not in room.speakers
    assert ws_ghost.closed is True
    assert "dj" in room.speakers

    # Same owner reconnecting replaces old socket cleanly without duplicate speakers
    ws_dj_new = _ClosableWS()
    await room.register_speaker("dj", ws_dj_new, "DJ", "desktop", user_id="u_dj")  # type: ignore[arg-type]
    assert ws_dj.closed is True
    assert list(room.speakers.keys()) == ["dj"]
    assert room.speakers["dj"].ws is ws_dj_new


@pytest.mark.anyio
async def test_send_pong_uses_conn_lock_and_preserves_t1_le_t2(tmp_path: Path) -> None:
    class _LockProbeWS:
        def __init__(self) -> None:
            self.sent: list[dict[str, Any]] = []
            self.in_flight = 0
            self.max_concurrent = 0

        async def send_json(self, data: dict[str, Any]) -> None:
            self.in_flight += 1
            self.max_concurrent = max(self.max_concurrent, self.in_flight)
            await asyncio.sleep(0.015)
            self.sent.append(data)
            self.in_flight -= 1

    room = SyncRoom(audio_cache=AudioCache(cache_dir=tmp_path), room_code="LOCK1")
    ws = _LockProbeWS()
    await room.register_speaker("sp1", ws, "Desk", "desktop", user_id="u1")  # type: ignore[arg-type]
    ws.sent.clear()

    # Concurrent broadcast_room_state + send_pong must serialize via conn.lock
    await asyncio.gather(
        room.broadcast_room_state(),
        room.send_pong("sp1", ws, {"type": "sync_ping", "seq": 9, "t0": 100.5}),  # type: ignore[arg-type]
        room.send_pong("sp1", ws, {"type": "sync_ping", "seq": "bad", "t0": float("nan")}),  # type: ignore[arg-type]
    )
    assert ws.max_concurrent == 1
    pongs = [m for m in ws.sent if m.get("type") == "sync_pong"]
    assert len(pongs) == 2
    assert pongs[0]["seq"] == 9
    assert pongs[0]["t0"] == 100.5
    assert pongs[0]["t1"] <= pongs[0]["t2"]
    assert pongs[1]["seq"] == 0
    assert pongs[1]["t0"] == 0.0
    assert pongs[1]["t1"] <= pongs[1]["t2"]

    # Stale/mismatched WebSocket is rejected cleanly
    assert await room.send_pong("sp1", FakeWebSocket(), {"seq": 1, "t0": 1.0}) is False  # type: ignore[arg-type]


@pytest.mark.anyio
async def test_nan_inf_and_malformed_numeric_guards(tmp_path: Path) -> None:
    import json

    room = SyncRoom(audio_cache=AudioCache(cache_dir=tmp_path), owner_user_id="u1")
    ws = FakeWebSocket()
    await room.register_speaker(
        "sp1",
        ws,  # type: ignore[arg-type]
        "Desk",
        "desktop",
        user_id="u1",
        offset_ms=float("nan"),
    )
    st = room.speakers["sp1"].state
    assert st.offset_ms == 0.0

    await room.update_speaker(
        "sp1",
        "sp1",
        {
            "volume": float("nan"),
            "offset_ms": float("inf"),
            "pos_x": float("-inf"),
            "pos_y": "not_a_number",
            "eq_bands": [1.0, float("nan"), 0.0, 0.0, 0.0],
        },
    )
    assert st.volume == 1.0
    assert st.offset_ms == 0.0
    assert st.pos_x == 0.0
    assert st.pos_y == 0.0
    assert st.eq_bands == [0.0, 0.0, 0.0, 0.0, 0.0]

    await room.update_telemetry("sp1", float("nan"), float("inf"), "locked")
    assert st.rtt_ms == 0.0
    assert st.drift_ms == 0.0
    assert st.sync_status == "locked"

    room.playback.audio_ready = True
    room.playback.anchor_position_sec = 12.0
    await room.seek("sp1", float("nan"))
    await room.seek("sp1", float("inf"))
    assert room.playback.anchor_position_sec == 12.0

    await room.set_master_volume("sp1", volume=float("nan"))
    assert room.master_volume == 1.0

    # Snapshot must serialize strictly with allow_nan=False
    json.dumps(room.build_snapshot(), allow_nan=False)


@pytest.mark.anyio
async def test_ytdlp_45s_circuit_breaker_notice_and_recovery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from backend.config import YTDLP_CIRCUIT_BREAKER_MS

    assert YTDLP_CIRCUIT_BREAKER_MS == pytest.approx(45_000.0)

    cache = AudioCache(cache_dir=tmp_path)

    async def _fail_ensure(*args: Any, **kwargs: Any) -> dict[str, Any]:
        raise RuntimeError("yt-dlp blocked")

    monkeypatch.setattr(cache, "ensure_track", _fail_ensure)
    monkeypatch.setattr(cache, "prefetch", lambda *args, **kwargs: None)

    room = SyncRoom(audio_cache=cache, room_code="BREAKER")
    ws = FakeWebSocket()
    await room.register_speaker("host", ws, "Host", "desktop", is_host=True)  # type: ignore[arg-type]
    room.queue.append(make_track("vidBreak001", 210.0))
    room.queue.append(make_track("vidRecover2", 195.0))

    ws.sent.clear()
    await room.play_queue_index(0)
    if room._load_task is not None:
        await room._load_task

    now = server_now_ms()
    assert room._ytdlp_blocked_until > now
    assert room._ytdlp_blocked_until <= now + 50_000.0
    assert room.playback.use_yt_iframe is True
    assert room.playback.fallback_reason != ""
    notices = [m for m in ws.sent if m.get("type") == "sync_notice"]
    assert len(notices) == 1
    assert notices[0]["level"] == "warning"
    assert notices[0]["code"] == "yt_iframe_fallback"
    assert notices[0]["video_id"] == "vidBreak001"

    # Simulate breaker expiry and successful recovery on next track
    room._ytdlp_blocked_until = server_now_ms() - 10.0

    async def _ok_ensure(video_id: str) -> dict[str, Any]:
        return {
            "video_id": video_id,
            "path": tmp_path / f"{video_id}.m4a",
            "mime_type": "audio/mp4",
            "duration_sec": 195.0,
        }

    monkeypatch.setattr(cache, "ensure_track", _ok_ensure)
    await room.play_queue_index(1)
    if room._load_task is not None:
        await room._load_task

    assert room.playback.use_yt_iframe is False
    assert room.playback.fallback_reason == ""
    assert room.playback.audio_url == "/api/audio/vidRecover2"


@pytest.mark.anyio
async def test_set_calibration_target_speaker_and_reset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache = AudioCache(cache_dir=tmp_path)

    async def _ok_ensure(video_id: str) -> dict[str, Any]:
        return {
            "video_id": video_id,
            "path": tmp_path / f"{video_id}.m4a",
            "mime_type": "audio/mp4",
            "duration_sec": 180.0,
        }

    monkeypatch.setattr(cache, "ensure_track", _ok_ensure)
    room = SyncRoom(audio_cache=cache, owner_user_id="u_host")
    ws1, ws2 = FakeWebSocket(), FakeWebSocket()
    await room.register_speaker("host", ws1, "Host", "desktop", user_id="u_host")  # type: ignore[arg-type]
    await room.register_speaker("sp2", ws2, "Phone", "mobile", user_id="u_2")  # type: ignore[arg-type]

    # Target valid speaker
    await room.set_calibration("host", True, target_speaker_id="sp2")
    assert room.calibration.active is True
    assert room.calibration.target_speaker_id == "sp2"

    # Unknown speaker id falls back to None
    await room.set_calibration("host", True, target_speaker_id="missing_sp")
    assert room.calibration.active is True
    assert room.calibration.target_speaker_id is None

    # Deactivating clears target_speaker_id
    await room.set_calibration("host", True, target_speaker_id="sp2")
    await room.set_calibration("host", False)
    assert room.calibration.active is False
    assert room.calibration.target_speaker_id is None

    # resume() clears active calibration + target_speaker_id
    room.playback.status = "paused"
    room.playback.audio_ready = True
    await room.set_calibration("host", True, target_speaker_id="sp2")
    assert room.calibration.active is True
    await room.resume("host")
    assert room.calibration.active is False
    assert room.calibration.target_speaker_id is None

    # play_queue_index() clears active calibration + target_speaker_id
    room.queue.append(make_track("vidCalReset", 180.0))
    await room.set_calibration("host", True, target_speaker_id="sp2")
    await room.play_queue_index(0)
    if room._load_task is not None:
        await room._load_task
    assert room.calibration.active is False
    assert room.calibration.target_speaker_id is None


@pytest.mark.anyio
async def test_mark_track_ready_duration_backfill_and_generation_guard(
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
    ws_host, ws_guest = FakeWebSocket(), FakeWebSocket()
    await room.register_speaker("host", ws_host, "Host", "desktop", user_id="u_host")  # type: ignore[arg-type]
    await room.register_speaker("guest", ws_guest, "Guest", "mobile", user_id="u_guest")  # type: ignore[arg-type]
    await room.update_speaker("host", "host", {"audio_unlocked": True})
    await room.update_speaker("guest", "guest", {"audio_unlocked": True})

    local_track = Track(
        video_id="local_abc1234",
        title="Uploaded Song",
        artist="DJ",
        duration_sec=0.0,
        source="local",
    )
    await room.add_to_queue("host", [local_track], play_if_idle=True)
    await asyncio.sleep(0.05)

    gen = room.playback.generation
    assert room.playback.status == "loading"
    assert room.playback.audio_duration_sec == 0.0

    # Stale generation and out-of-range/non-finite durations are ignored
    room.mark_track_ready("host", gen - 1, duration_sec=185.0)
    assert room.playback.audio_duration_sec == 0.0
    room.mark_track_ready("host", gen, duration_sec=float("nan"))
    room.mark_track_ready("host", gen, duration_sec=0.5)
    room.mark_track_ready("host", gen, duration_sec=20000.0)
    assert room.playback.audio_duration_sec == 0.0

    # Transition to playing with 0.0 duration first, then late-decoding speaker reports duration
    room.mark_track_ready("host", gen)
    room.mark_track_ready("guest", gen)
    await asyncio.sleep(0.05)
    assert room.playback.status == "playing"

    ws_host.sent.clear()
    room.mark_track_ready("guest", gen, duration_sec=185.0)
    await asyncio.sleep(0.02)

    assert room.playback.audio_duration_sec == pytest.approx(185.0)
    assert room.playback.track is not None
    assert room.playback.track.duration_sec == pytest.approx(185.0)
    updates = [m for m in ws_host.sent if m.get("type") == "playback_update"]
    assert len(updates) >= 1
    assert updates[-1]["playback"]["audio_duration_sec"] == pytest.approx(185.0)
