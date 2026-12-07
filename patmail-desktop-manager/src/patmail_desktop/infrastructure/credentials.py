"""Read an opt-in repository-scoped Windows Generic Credential."""

import sys


def github_token(owner: str, repository: str) -> str | None:
    if sys.platform != "win32":
        return None
    import pywintypes
    import win32cred

    try:
        credential = win32cred.CredRead(
            f"PatmailDesktop/GitHub/{owner}/{repository}", win32cred.CRED_TYPE_GENERIC, 0
        )
    except pywintypes.error as error:
        if error.winerror == 1168:  # ERROR_NOT_FOUND
            return None
        raise
    blob = credential["CredentialBlob"]
    token = blob.decode("utf-16-le").rstrip("\0") if isinstance(blob, bytes) else str(blob)
    if not token or not token.isascii() or any(character.isspace() for character in token):
        raise ValueError("Windows 凭据中的 GitHub Token 格式无效")
    return token
