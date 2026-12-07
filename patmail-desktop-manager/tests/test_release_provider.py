import httpx
import pytest

from patmail_desktop.infrastructure.releases import GitHubReleaseProvider


def test_semver_order_and_exact_package_asset() -> None:
    payload = [
        {
            "tag_name": "v1.9.0",
            "prerelease": False,
            "assets": [
                {
                    "name": "patmail-extension-v1.9.0.zip",
                    "browser_download_url": "https://x/19.zip",
                    "size": 10,
                }
            ],
        },
        {
            "tag_name": "v1.10.0",
            "prerelease": False,
            "assets": [
                {
                    "name": "patmail-extension-v1.10.0.zip",
                    "browser_download_url": "https://x/110.zip",
                    "size": 11,
                }
            ],
        },
        {"tag_name": "v2.0.0-beta.1", "prerelease": True, "assets": []},
    ]

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.params["per_page"] == "100"
        return httpx.Response(200, json=payload, headers={"ETag": 'W/"abc"'})

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        result = GitHubReleaseProvider(client=client).latest()
    assert str(result.release.version) == "1.10.0"
    assert result.release.package_asset().url.endswith("110.zip")
    assert result.etag == 'W/"abc"'


def test_beta_channel_and_not_modified() -> None:
    payload = [{"tag_name": "v2.0.0-beta.1", "prerelease": True, "assets": []}]

    def handler(request: httpx.Request) -> httpx.Response:
        if request.headers.get("If-None-Match"):
            return httpx.Response(304)
        return httpx.Response(200, json=payload)

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        provider = GitHubReleaseProvider(client=client)
        beta = provider.latest("beta")
        unchanged = provider.latest("beta", etag='"x"')
    assert str(beta.release.version) == "2.0.0-beta.1"
    assert unchanged.not_modified


def test_http_errors_propagate() -> None:
    with httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(404))) as client:
        with pytest.raises(httpx.HTTPStatusError):
            GitHubReleaseProvider(client=client).latest()
