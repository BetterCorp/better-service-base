from __future__ import annotations

import json

import bsb.registry_client as registry_client
import pytest


def test_scoped_dotted_identifiers_and_traversal():
    assert registry_client.parse_plugin_id('@acme/service.worker') == ('@acme', 'service.worker')
    for value in ('../worker', 'a/b/c', '/worker', 'worker\n'):
        with pytest.raises(ValueError):
            registry_client.parse_plugin_id(value)


def test_failed_install_does_not_poison_existing_snapshots(tmp_path, monkeypatch):
    schema = {"pluginId": "service-demo", "events": {}, "source": {"language": "nodejs"}}
    monkeypatch.setattr(registry_client, "get_plugin_schema", lambda *_: schema)
    first = registry_client.install_plugin("org/service-demo", tmp_path, "nodejs")
    before = first.read_bytes()
    with pytest.raises(ValueError, match="collide"):
        registry_client.install_plugin("org/service_demo", tmp_path, "nodejs")
    assert first.read_bytes() == before
    assert list(first.parent.glob("*.json")) == [first]
    assert registry_client.sync_clients(tmp_path)


def test_registry_errors_retain_bounded_details(monkeypatch):
    from io import BytesIO
    from urllib.error import HTTPError
    import bsb.http as http
    body = b'{"error":"Invalid plugin","code":"VALIDATION","details":[{"path":"version","message":"exact version required"}]}'
    error = HTTPError("https://registry.example/plugins", 400, "Bad request", {}, BytesIO(body))
    class Opener:
        def open(self, *_args, **_kwargs):
            raise error
    monkeypatch.setattr(http, "build_opener", lambda *_: Opener())
    with pytest.raises(RuntimeError, match=r"Invalid plugin \[VALIDATION\].*version: exact version required"):
        registry_client.registry_request("POST", "/plugins")
    assert error.fp.closed

def test_error_body_failure_preserves_authentication_status(monkeypatch):
    from io import BytesIO
    from urllib.error import HTTPError
    import bsb.http as http
    class BrokenBody(BytesIO):
        def read(self, *_):
            raise TimeoutError("body stalled")
    error = HTTPError("https://vault.example/config", 401, "Unauthorized", {}, BrokenBody())
    class Opener:
        def open(self, *_args, **_kwargs):
            raise error
    monkeypatch.setattr(http, "build_opener", lambda *_: Opener())
    with pytest.raises(HTTPError) as caught:
        http.json_request("GET", "https://vault.example/config")
    assert caught.value is error and caught.value.code == 401 and error.fp.closed


class _Response:
    def __enter__(self) -> '_Response':
        return self

    def __exit__(self, *_args: object) -> None:
        return None

    def read(self) -> bytes:
        return b'{}'


def test_optional_read_sends_configured_registry_token(monkeypatch) -> None:
    authorization: list[str | None] = []

    def fake_request(method, url, **kwargs):
        authorization.append(kwargs['headers'].get('Authorization'))
        return {}

    monkeypatch.setattr(registry_client, 'REGISTRY_TOKEN', 'private-read-token')
    monkeypatch.setattr(registry_client, 'json_request', fake_request)

    registry_client.registry_request('GET', '/plugins')

    assert authorization == ['Bearer private-read-token']


def test_custom_target_does_not_inherit_configured_registry_token(monkeypatch) -> None:
    authorization: list[str | None] = []

    def fake_request(method, url, **kwargs):
        authorization.append(kwargs['headers'].get('Authorization'))
        return {}

    monkeypatch.setattr(registry_client, 'REGISTRY_URL', 'https://registry.example')
    monkeypatch.setattr(registry_client, 'REGISTRY_TOKEN', 'must-not-leak')
    monkeypatch.setattr(registry_client, 'json_request', fake_request)

    registry_client.registry_request('GET', '/plugins', target='https://custom.example')
    assert authorization == [None]

    with pytest.raises(RuntimeError, match='explicit token'):
        registry_client.registry_request('POST', '/plugins', require_auth=True, target='https://custom.example')

    registry_client.registry_request('POST', '/plugins', require_auth=True, target='https://custom.example', token='custom-token')
    assert authorization[-1] == 'Bearer custom-token'


@pytest.mark.parametrize(("manifest_version", "expected"), [("2.4.6", "2.4.6"), (None, "1.2.3")])
def test_publish_uses_discovered_plugin_version_consistently(tmp_path, monkeypatch, manifest_version, expected):
    (tmp_path / "pyproject.toml").write_text('[project]\nname = "example-package"\nversion = "1.2.3"\nrequires-python = ">=3.11"\n')
    entry = {"id": "service-demo", "category": "service"}
    if manifest_version is not None:
        entry["version"] = manifest_version
    (tmp_path / "bsb-plugin.json").write_text(json.dumps({"python": [entry]}))
    schema_dir = tmp_path / "lib" / "schemas"
    schema_dir.mkdir(parents=True)
    (schema_dir / "service-demo.json").write_text(json.dumps({
        "pluginName": "service-demo", "version": "9.9.9", "events": {}
    }))
    requests = []
    monkeypatch.setattr(registry_client, "build_project", lambda _root: {})
    monkeypatch.setattr(registry_client, "registry_request", lambda method, path, body, **kwargs: requests.append((method, path, body, kwargs)) or {})

    registry_client.publish_plugins(tmp_path, org="acme", token="token")

    assert len(requests) == 1
    method, path, body, options = requests[0]
    assert (method, path) == ("POST", "/plugins")
    assert body["version"] == expected
    assert body["eventSchema"]["version"] == expected
    assert body["package"] == {"python": "example-package"}
    assert body["visibility"] == "public" and "documentation" in body and "runtime" in body
    assert options["require_auth"] is True and options["token"] == "token"

    requests.clear()
    registry_client.publish_plugins(tmp_path, target="https://vault.example", org="acme", token="token")
    method, path, body, options = requests[0]
    assert (method, path) == ("POST", "/api/plugins/publish")
    assert set(body) == {"org", "name", "version", "language", "metadata", "eventSchema", "package"}
    assert body["eventSchema"]["pluginId"] == "service-demo"
    assert options["target"] == "https://vault.example"


def test_publish_rejects_documentation_escape_before_upload(tmp_path, monkeypatch):
    root = tmp_path / "project"
    root.mkdir()
    (tmp_path / "private.md").write_text("private fixture")
    (root / "bsb-plugin.json").write_text(json.dumps({"python": [
        {"id": "service-demo", "documentation": ["../private.md"]}
    ]}))
    monkeypatch.setattr(registry_client, "build_project", lambda _root: {})
    requests = []
    monkeypatch.setattr(registry_client, "registry_request", lambda *args, **kwargs: requests.append(args) or {})
    with pytest.raises(ValueError, match="within the project"):
        registry_client.publish_plugins(root, token="token")
    assert requests == []
    # Vault uploads omit documentation and must not read its paths at all.
    registry_client.publish_plugins(root, target="https://vault.example", token="token")
    assert len(requests) == 1 and "documentation" not in requests[0][2]


@pytest.mark.parametrize("fallback", [False, True])
@pytest.mark.parametrize("second_docs", [["missing.md"], ["missing/child.md", "present.md"], []])
def test_publish_multiple_plugins_skips_optional_missing_docs(tmp_path, monkeypatch, fallback, second_docs):
    (tmp_path / "present.md").write_text("Plugin documentation")
    if fallback:
        (tmp_path / "README.md").write_text("Fallback documentation")
    (tmp_path / "bsb-plugin.json").write_text(json.dumps({"python": [
        {"id": "service-first", "documentation": ["present.md"]},
        {"id": "service-second", "documentation": second_docs},
    ]}))
    monkeypatch.setattr(registry_client, "build_project", lambda _root: {})
    requests = []
    monkeypatch.setattr(registry_client, "registry_request", lambda *args, **kwargs: requests.append(args) or {})

    assert len(registry_client.publish_plugins(tmp_path, token="token")) == 2
    assert [request[2]["name"] for request in requests] == ["service-first", "service-second"]
    assert requests[0][2]["documentation"] == ["Plugin documentation"]
    expected = ["Plugin documentation"] if "present.md" in second_docs else ["Fallback documentation"] if fallback else []
    assert requests[1][2]["documentation"] == expected
