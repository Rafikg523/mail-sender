from shared.security import (
    assert_deployment_env,
    is_valid_email_address,
    make_session_token,
    path_is_within,
    secrets_equal,
    session_token_ok,
    split_address_list,
)


def test_email_rejects_html_breakout():
    assert is_valid_email_address("jan.kowalski@example.com")
    assert not is_valid_email_address('"><img src=x>@a.b')
    assert not is_valid_email_address("a b@example.com")
    assert not is_valid_email_address("jan@example")


def test_split_address_list_dedupes_and_normalizes():
    assert split_address_list(" A@B.com, a@b.com; c@d.com ") == ["a@b.com", "c@d.com"]


def test_path_jail():
    root = "/data/uploads"
    assert path_is_within(root, "/data/uploads/1/plik.pdf")
    assert path_is_within(root, "/data/uploads")
    assert not path_is_within(root, "/data/uploads/../etc/passwd")
    assert not path_is_within(root, "/etc/passwd")
    assert not path_is_within(root, "/data/uploads_evil/plik.pdf")


def test_session_token_roundtrip_and_expiry():
    secret = "x" * 32
    now = 1_700_000_000
    token = make_session_token(secret, 60, now=now)
    assert session_token_ok(token, secret, now=now + 30)
    assert not session_token_ok(token, secret, now=now + 61)
    assert not session_token_ok(token + "ab", secret, now=now)
    assert not session_token_ok(token, "y" * 32, now=now)


def test_runtime_secrets_reject_placeholders():
    try:
        assert_deployment_env("change_me_app_password", "z" * 32, "redis-haslo-ok", "postgresql://u:tajne@db/m")
    except RuntimeError:
        pass
    else:
        raise AssertionError("placeholder password should be rejected")

    assert not secrets_equal("krotkie", "inne-haslo-dluzsze")
    assert secrets_equal("to-samo-haslo", "to-samo-haslo")
    assert_deployment_env("prawdziwe-haslo", "z" * 32, "redis-haslo-ok", "postgresql://u:tajne@db/m")
