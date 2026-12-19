from concurrent.futures import ThreadPoolExecutor
from time import monotonic, sleep

from patmail_desktop.infrastructure.native_sessions import NativeSessions, Pending


def test_command_receipt_is_bound_to_session_and_transaction():
    sessions = NativeSessions()
    extension = "a" * 32
    hello = sessions.receive(extension, "hello", {"extensionVersion": "1.0.0"})
    nonce = str(hello["sessionNonce"])
    with ThreadPoolExecutor(max_workers=1) as pool:
        command = pool.submit(sessions.request, extension, "prepare", "transaction-a", 2)
        pending = []
        deadline = monotonic() + 1
        while not pending and monotonic() < deadline:
            pending = sessions.receive(extension, "poll_commands", {"sessionNonce": nonce})["commands"]
            sleep(0.01)
        assert len(pending) == 1
        identifier = pending[0]["commandId"]
        payload = {
            "sessionNonce": nonce,
            "commandId": identifier,
            "transactionId": "transaction-a",
            "status": "rejected",
            "detail": "global_business_admission_unavailable",
        }
        assert not sessions.receive("b" * 32, "ack_command", payload)["ok"]
        assert not sessions.receive(extension, "ack_command", {**payload, "transactionId": "other"})["ok"]
        assert sessions.receive(extension, "ack_command", payload)["ok"]
        assert command.result()["status"] == "rejected"
        assert not sessions.receive(extension, "ack_command", payload)["ok"]

    second_nonce = sessions.receive(extension, "hello", {"extensionVersion": "1.0.1"})["sessionNonce"]
    assert second_nonce != nonce
    assert not sessions.receive(extension, "heartbeat", {"sessionNonce": nonce})["ok"]


def test_a_re_handshake_keeps_an_in_flight_command_deliverable():
    """Session churn must not abort an admitted in-flight command.

    The bridge re-handshakes in bursts right after (re)connecting; a hello
    that lands between command issue and the next poll used to clear the
    pending envelope and fail the request instantly, aborting a recovery
    that was already admitted.
    """
    sessions = NativeSessions(lambda _payload, _issued: {"admitted": True})
    extension = "a" * 32
    first = sessions.receive(extension, "hello", {"extensionVersion": "1.0.0"})
    with ThreadPoolExecutor(max_workers=1) as pool:
        command = pool.submit(sessions.request, extension, "prepare", "transaction-a", 5)
        deadline = monotonic() + 1
        while sessions._pending is None and monotonic() < deadline:  # noqa: SLF001
            sleep(0.01)
        refreshed = sessions.receive(extension, "hello", {"extensionVersion": "1.0.0"})
        assert refreshed["ok"] and refreshed["sessionNonce"] != first["sessionNonce"]
        nonce = str(refreshed["sessionNonce"])
        pending = []
        deadline = monotonic() + 1
        while not pending and monotonic() < deadline:
            pending = sessions.receive(extension, "poll_commands", {"sessionNonce": nonce})["commands"]
            sleep(0.01)
        assert len(pending) == 1
        receipt = {
            "sessionNonce": nonce,
            "commandId": pending[0]["commandId"],
            "transactionId": "transaction-a",
            "status": "accepted",
        }
        assert sessions.receive(extension, "ack_command", receipt)["ok"]
        assert command.result()["status"] == "accepted"


def test_a_re_handshake_retires_an_expired_command():
    """A command past its expiresAt is dropped by the next hello, not retargeted."""
    sessions = NativeSessions(lambda _payload, _issued: {"admitted": True})
    extension = "a" * 32
    sessions.receive(extension, "hello", {"extensionVersion": "1.0.0"})
    sessions._pending = Pending(  # noqa: SLF001
        "stale-nonce",
        {
            "commandId": "c1",
            "transactionId": "transaction-a",
            "action": "prepare",
            "issuedAt": "2026-01-01T00:00:00+00:00",
            "expiresAt": "2026-01-01T00:00:01+00:00",
        },
        monotonic() - 1,
    )
    assert sessions.receive(extension, "hello", {"extensionVersion": "1.0.1"})["ok"]
    assert sessions._pending is None  # noqa: SLF001
