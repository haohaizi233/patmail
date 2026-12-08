from concurrent.futures import ThreadPoolExecutor
from time import monotonic, sleep

from patmail_desktop.infrastructure.native_sessions import NativeSessions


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
