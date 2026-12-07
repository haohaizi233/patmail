from patmail_desktop.domain.policy import (
    DeploymentPolicy,
    DesktopUpdatePlan,
    LocalPolicyProvider,
    UpdateOutcome,
)


def test_local_policy_is_deterministic_and_restricts_versions():
    provider = LocalPolicyProvider(DeploymentPolicy(pinned_version="2.0.0", minimum_version="1.2.3"))
    policy = provider.policy()
    assert not policy.allows("1.0.0", "device", 100)
    assert policy.allows("2.0.0", "device", 100)
    assert not policy.allows("2.0.0", "device", 0)
    assert {policy.allows("2.0.0", "device", 50) for _ in range(32)} in ({True}, {False})
    assert not DeploymentPolicy(minimum_version="2.0.0").allows("1.1.0", "device", 100)
    assert not DeploymentPolicy(blocked_versions=frozenset({"2.0.0"})).allows("2.0.0", "device", 100)
    report = UpdateOutcome("device", "2.0.0", "COMMITTED", True)
    provider.report(report)
    assert provider.reports == [report]


def test_desktop_update_plan_only_accepts_independent_future_desktop_binary():
    plan = DesktopUpdatePlan("1.1.0", "PatmailDesktopManager-v1.1.0-x64.zip", "0" * 64)
    assert plan.matches_running_product("1.0.0")
    assert not plan.matches_running_product("1.2.0")
    assert not DesktopUpdatePlan("1.1.0", "patmail-extension-v1.1.0.zip", "0" * 64).matches_running_product(
        "1.0.0"
    )
