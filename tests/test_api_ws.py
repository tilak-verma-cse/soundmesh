"""Integration tests for FastAPI REST endpoints, byte-range serving, and multi-room WebSockets."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend import main as app_main
from backend.audio_cache import AudioCache
from backend.auth_service import AuthService
from backend.db import Database
from backend.room_manager import RoomManager


def _isolate(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Database:
    db = Database(db_path=tmp_path / "ws_test.db")
    auth = AuthService(db=db)
    cache = AudioCache(cache_dir=tmp_path / "cache")
    rm = RoomManager(db=db, audio_cache=cache)
    monkeypatch.setattr(app_main, "db", db)
    monkeypatch.setattr(app_main, "auth_service", auth)
    monkeypatch.setattr(app_main, "audio_cache", cache)
    monkeypatch.setattr(app_main, "room_manager", rm)
    return db


def test_http_pages_and_info(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    db = _isolate(tmp_path, monkeypatch)
    try:
        with TestClient(app_main.app) as client:
            for route in ("/", "/join", "/room/STUDIO"):
                r = client.get(route)
                assert r.status_code == 200
                assert "SoundMesh" in r.text

            r_health = client.get("/api/health")
            assert r_health.status_code == 200
            assert r_health.json()["ok"] is True

            r_info = client.get("/api/info")
            assert r_info.status_code == 200
            info = r_info.json()
            assert info["qr_data_uri"].startswith("data:image/png;base64,")
            assert isinstance(info["lan_ips"], list) and len(info["lan_ips"]) >= 1
            assert "/room/STUDIO" in info["join_url"]

            r_qr = client.get("/api/qr", params={"url": "http://192.168.1.10:8765/room/STUDIO"})
            assert r_qr.status_code == 200
            assert r_qr.headers["content-type"] == "image/png"
            assert r_qr.content[:8] == b"\x89PNG\r\n\x1a\n"
    finally:
        db.close()


def test_audio_range_serving(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    db = _isolate(tmp_path, monkeypatch)
    sample_id = "rangeTest01"
    cache_dir = app_main.audio_cache.cache_dir
    sample_file = cache_dir / f"{sample_id}.m4a"
    payload = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    sample_file.write_bytes(payload)
    (cache_dir / f"{sample_id}.meta.json").write_text(
        json.dumps({"duration_sec": 12.0}), encoding="utf-8"
    )
    try:
        with TestClient(app_main.app) as client:
            res = client.get(f"/api/audio/{sample_id}", headers={"Range": "bytes=0-15"})
            assert res.status_code == 206
            assert res.content == payload[:16]
            assert res.headers.get("accept-ranges") == "bytes"
    finally:
        db.close()


def test_websocket_ntp_ping_leader_and_room_isolation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = _isolate(tmp_path, monkeypatch)
    try:
        with TestClient(app_main.app) as client:
            client.post("/api/auth/guest", json={"name": "Alex"})
            c1 = client.post("/api/rooms", json={"name": "Room A", "is_public": True}).json()["room"]["code"]
            c2 = client.post("/api/rooms", json={"name": "Room B", "is_public": True}).json()["room"]["code"]

            with client.websocket_connect(f"/ws/{c1}?client_id=host_pc&name=HostPC") as ws_host:
                welcome_host = ws_host.receive_json()
                assert welcome_host["type"] == "welcome"
                assert welcome_host["is_leader"] is True
                assert ws_host.receive_json()["type"] == "room_state"

                with client.websocket_connect(f"/ws/{c1}?client_id=phone_1&name=Pixel") as ws_phone:
                    welcome_phone = ws_phone.receive_json()
                    assert welcome_phone["type"] == "welcome"
                    assert welcome_phone["is_leader"] is False
                    assert ws_host.receive_json()["type"] == "room_state"
                    assert ws_phone.receive_json()["type"] == "room_state"

                    # Separate Room B speaker should stay isolated
                    with client.websocket_connect(f"/ws/{c2}?client_id=other_1&name=Other") as ws_other:
                        assert ws_other.receive_json()["type"] == "welcome"
                        assert ws_other.receive_json()["type"] == "room_state"

                        # NTP sync_ping fast path
                        ws_phone.send_json({"type": "sync_ping", "seq": 7, "t0": 1234.5})
                        pong = ws_phone.receive_json()
                        assert pong["type"] == "sync_pong"
                        assert pong["seq"] == 7
                        assert pong["t1"] <= pong["t2"]

                        # Pass leadership from host_pc to phone_1
                        ws_host.send_json({"type": "assign_leader", "target_id": "phone_1"})
                        h_lc = ws_host.receive_json()
                        p_lc = ws_phone.receive_json()
                        assert h_lc["type"] == "leader_changed" and h_lc["leader_id"] == "phone_1"
                        assert p_lc["type"] == "leader_changed" and p_lc["leader_id"] == "phone_1"
                        h_rs = ws_host.receive_json()
                        p_rs = ws_phone.receive_json()
                        assert h_rs["state"]["leader_speaker_id"] == "phone_1"
                        assert p_rs["state"]["leader_speaker_id"] == "phone_1"

                        # Now phone_1 (new leader) triggers calibration
                        ws_phone.send_json({"type": "set_calibration", "active": True})
                        assert ws_host.receive_json()["state"]["calibration"]["active"] is True
                        assert ws_phone.receive_json()["state"]["calibration"]["active"] is True

                        # Room B remained untouched (leader_speaker_id is still other_1)
                        ws_other.send_json({"type": "sync_ping", "seq": 1, "t0": 10.0})
                        assert ws_other.receive_json()["type"] == "sync_pong"
    finally:
        db.close()


def test_websocket_malformed_nan_inputs_calibration_target_and_track_ready(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = _isolate(tmp_path, monkeypatch)
    try:
        with TestClient(app_main.app) as client:
            client.post("/api/auth/guest", json={"name": "HostDJ"})
            code = client.post(
                "/api/rooms", json={"name": "Resilience Room", "is_public": True}
            ).json()["room"]["code"]

            with client.websocket_connect(
                f"/ws/{code}?client_id=host_1&name=HostPC&offset_ms=NaN"
            ) as ws_host:
                welcome = ws_host.receive_json()
                assert welcome["type"] == "welcome"
                room_state = ws_host.receive_json()["state"]
                assert room_state["speakers"][0]["offset_ms"] == 0.0

                with client.websocket_connect(
                    f"/ws/{code}?client_id=spk_2&name=Phone"
                ) as ws_spk2:
                    assert ws_spk2.receive_json()["type"] == "welcome"
                    assert ws_host.receive_json()["type"] == "room_state"
                    assert ws_spk2.receive_json()["type"] == "room_state"

                    # Malformed / NaN / Infinity inputs must not crash the WS loop or corrupt state
                    ws_host.send_json(
                        {
                            "type": "telemetry",
                            "rtt_ms": "bad",
                            "drift_ms": "NaN",
                            "sync_status": "locked",
                        }
                    )
                    ws_host.send_text('{"type": "seek", "position_sec": NaN}')
                    ws_host.send_text('{"type": "set_master_volume", "volume": Infinity}')
                    ws_host.send_json({"type": "play_index", "index": "bad_int"})
                    ws_host.send_json({"type": "remove_queue", "index": None})
                    ws_host.send_json(
                        {"type": "move_queue", "from_index": "x", "to_index": "y"}
                    )
                    ws_host.send_json({"type": "upvote_queue", "index": "bad"})
                    ws_host.send_json(
                        {
                            "type": "track_ready",
                            "generation": "bad",
                            "duration_sec": "NaN",
                        }
                    )
                    ws_host.send_text(
                        '{"type": "sync_ping", "seq": "bad", "t0": NaN}'
                    )
                    pong_bad = None
                    for _ in range(5):
                        msg = ws_host.receive_json()
                        if msg.get("type") == "sync_pong":
                            pong_bad = msg
                            break
                    assert pong_bad is not None
                    assert pong_bad["seq"] == 0
                    assert pong_bad["t0"] == 0.0
                    assert pong_bad["t1"] <= pong_bad["t2"]

                    # Consume master_volume broadcast triggered above if any, or test set_calibration directly
                    # Drain any pending room_state from set_master_volume by sending valid set_calibration
                    ws_host.send_json(
                        {
                            "type": "set_calibration",
                            "active": True,
                            "target_speaker_id": "spk_2",
                        }
                    )
                    cal_msg = None
                    for _ in range(5):
                        msg = ws_host.receive_json()
                        if msg.get("type") == "room_state" and msg["state"]["calibration"]["active"]:
                            cal_msg = msg
                            break
                    assert cal_msg is not None
                    assert cal_msg["state"]["calibration"]["target_speaker_id"] == "spk_2"

                    # Verify track_ready forwards duration_sec to room playback
                    room = app_main.room_manager.get_or_load_room(code)
                    assert room is not None
                    from backend.models import Track

                    room.queue.append(
                        Track(
                            video_id="local_ws12345",
                            title="Local WS Track",
                            duration_sec=0.0,
                            source="local",
                        )
                    )
                    room.playback.track = room.queue[0]
                    room.playback.queue_index = 0
                    room.playback.generation = 5
                    room.playback.audio_duration_sec = 0.0
                    room.playback.status = "loading"

                    ws_host.send_json(
                        {
                            "type": "track_ready",
                            "generation": 5,
                            "duration_sec": 185.0,
                        }
                    )
                    # Follow with sync_ping to ensure track_ready message has been processed
                    ws_host.send_json({"type": "sync_ping", "seq": 42, "t0": 500.0})
                    while True:
                        m = ws_host.receive_json()
                        if m.get("type") == "sync_pong" and m.get("seq") == 42:
                            break
                    assert room.playback.audio_duration_sec == pytest.approx(185.0)
                    assert room.playback.track.duration_sec == pytest.approx(185.0)

                    # Verify malformed/NaN seek with audio_ready=True preserves anchor_position_sec,
                    # and malformed/NaN telemetry preserves prior valid rtt_ms/drift_ms
                    room.playback.audio_ready = True
                    room.playback.anchor_position_sec = 42.5
                    room.speakers["host_1"].state.rtt_ms = 12.5
                    room.speakers["host_1"].state.drift_ms = -3.0

                    ws_host.send_text('{"type": "seek", "position_sec": NaN}')
                    ws_host.send_text('{"type": "seek", "position_sec": Infinity}')
                    ws_host.send_json({"type": "seek", "position_sec": "bad"})
                    ws_host.send_json({"type": "seek"})
                    ws_host.send_json(
                        {
                            "type": "telemetry",
                            "rtt_ms": "bad",
                            "drift_ms": None,
                            "sync_status": "locked",
                        }
                    )
                    ws_host.send_json({"type": "sync_ping", "seq": 43, "t0": 501.0})
                    while True:
                        m = ws_host.receive_json()
                        if m.get("type") == "sync_pong" and m.get("seq") == 43:
                            break
                    assert room.playback.anchor_position_sec == pytest.approx(42.5)
                    assert room.speakers["host_1"].state.rtt_ms == pytest.approx(12.5)
                    assert room.speakers["host_1"].state.drift_ms == pytest.approx(-3.0)
    finally:
        db.close()
