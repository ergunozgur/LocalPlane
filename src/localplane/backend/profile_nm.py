"""Single-target write composition and the separate, grantless recovery reader.

The stock browser boundary is profile_console. It creates a separate session
for each decision, not a reusable executor. The independent inspector never
turns a reading into a release decision or a new grant.
"""
from __future__ import annotations

from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import socket
from typing import Callable

from localplane.agent.identity import identify_host
from localplane.agent.providers import profile_nm as nm
from localplane.agent.providers.connectivity_collector import kernel_identity
from localplane.agent.providers.profile_settings import require
from localplane.backend import connectivity, profile_operation
from localplane.backend.changes import ChangeService
from localplane.backend.domain.identity import IdentityBasis, identify_interface
from localplane.backend.domain.management_path import read_transport
from localplane.backend.domain.profile import (
    Checkpoint, InspectedReading, PendingReading, PlannedProfile, Reading, Target, WINDOW,
)
from localplane.backend.profile_recovery import Inspector
from localplane.backend.profile_operation import OPERATION, ProfileOperation, ProfilePath
from localplane.backend.runs import RunService


def _now():
    return datetime.now(timezone.utc)


def target_from(context, record, policy) -> Target:
    """Candidate for independent selection, never an authorization."""
    snapshot = connectivity.snapshot(context, record, policy)
    require(snapshot.profile_editor is not None)
    return profile_operation._target(context, record, snapshot)


class _Transport:
    """One approved transition. An ambiguous call permanently consumes its step."""

    def __init__(self, context, grant, authority):
        self.context, self.target, self._authority = context, grant, authority
        row = context.ingestor.provider_readings.latest_connectivity(grant.host, grant.object_id)
        item, = json.loads(row["bounded_records"])
        self._identity = item["identity"]
        self._bus_id = None
        self._lease = self._raw_lease = None
        self.plan = self.baseline = None
        self._phase = "initial"
        self.console_path = None
        self.check_request = None
        self.keep_path = None

    def _identity_check(self, *, mutating=False):
        t = self.target
        host = identify_host()
        hello = self.context.client.hello()
        identity = kernel_identity(t.index)
        obj = identify_interface(t.host, identity["name"], identity["mac_address"],
                                 identity["mac_is_permanent"], identity["device_path"])
        require(host.identity_confidence == "high" and host.host_id == hello["host"]["host_id"] == t.host
                and host.boot_id == hello["host"]["boot_id"] == t.boot == identity["boot_id"]
                and hello["agent"]["agent_instance_id"] == t.agent
                and identity == self._identity and identity["name"] == t.interface
                and identity["ifindex"] == t.index and identity["network_namespace"] == t.namespace
                and obj.basis in (IdentityBasis.DEVICE_PATH, IdentityBasis.PERMANENT_MAC)
                and obj.object_id == t.object_id)
        if mutating:
            capabilities = [c for c in hello["capabilities"] if c["capability"] == OPERATION]
            require(len(capabilities) == 1 and capabilities[0]["mutating"] is True
                    and str(capabilities[0]["version"]) == "1" and capabilities[0]["status"] == "available")
            if self.console_path:
                scope = capabilities[0]["detail"]
                require(scope == {"interface": t.interface, "device": t.device, "settings": t.settings,
                                  "owner": t.owner, "bus_id": self._bus_id})

    def authorized(self, profile):
        if self.plan is None or profile != self.plan or self._authority(profile) is not True:
            return False
        self._identity_check(mutating=True)
        return True

    @contextmanager
    def _sample(self, *, inspect=False, mutating=False, dispatch=None):
        self._identity_check(mutating=mutating)
        with nm._Bus(self.target) as bus:
            bus_id = bus.bus_id()
            if self._bus_id is None:
                self._bus_id = bus_id
            require(bus_id == self._bus_id)
            if dispatch is not None:
                # Process creation can race a saved-only edit. Both stable
                # samples and the final authority checks must follow readiness.
                dispatch.prepare(bus.connection, self._binding())
            if self.baseline is None and not inspect:
                bus.signatures()
            if self.console_path and not inspect:
                bus.permissions()
            independent = inspect and self._authority is None
            sample = (lambda: bus.sample(inspecting=True)) if independent else bus.sample
            value = sample()
            require(sample() == value and bus.owner() == self.target.owner)
            self._identity_check(mutating=mutating)
            target = self.target
            if inspect and (value.lease is None or independent):
                # This NEW active path is read-only. Never rebind the grant.
                target = Target.model_validate(target.model_copy(update={"active": value.active}))
            require(value.active == target.active)
            fields = dict(target=target, observed_at=_now(), saved=value.saved, applied=value.applied,
                          remainder=value.remainder, generation=value.generation, revision=value.revision)
            if independent:
                # Unique names and object paths are only unique within one bus.
                # Bind the full kernel identity too, even across inventory refreshes.
                if value.lease is not None:
                    yield bus, PendingReading(**fields, checkpoint="present", binding_digest=self._binding())
                else:
                    yield bus, InspectedReading(**fields, checkpoint=None, binding_digest=self._binding())
            else:
                require(value.lease is None or value.lease == self._raw_lease)
                yield bus, Reading(**fields, checkpoint=self._lease if value.lease else None)

    def read(self, target):
        require(target == self.target)
        with self._sample() as (_, reading):
            return reading

    def inspect(self):
        with self._sample(inspect=True) as (_, reading):
            return reading

    def _remaining(self):
        # Keep the existing two-second dispatch margin on both clocks.
        wall = (self._lease.expires - _now()).total_seconds()
        boot = WINDOW - (nm.boot_ms() - self._raw_lease[1]) / 1000
        return min(wall, boot) - 2

    def _send_budget(self, path):
        """After observer handoff, only in-memory and accepted-socket checks."""
        self.check_request()
        now = _now()
        remaining = self._remaining()
        require(remaining > 0 and now < self.plan.expires_at
                and 0 <= (now - datetime.fromisoformat(path.observed_at)).total_seconds() <= 5)
        return remaining

    @contextmanager
    def _claim(self, phase, expected, *, path=None, dispatch=None):
        require(self._phase == phase and self.authorized(self.plan))
        with self._sample(mutating=True, dispatch=dispatch) as (bus, current):
            require(current == expected.model_copy(update={"observed_at": current.observed_at})
                    and current.remainder == self.baseline.remainder
                    and self._authority(self.plan) is True and self._phase == phase)
            if phase != "initial":
                require(current.checkpoint == self._lease and self._lease is not None
                        and bus.checkpoint() == self._raw_lease)
            require(bus.owner() == self.target.owner)
            if phase in ("armed", "saved"):
                # The engine's replan predates this sample. In particular a
                # slow save can leave very little of the same proof's 5 s.
                require(profile_operation.path_matches(self.context, path, self.plan))
            if phase == "applied" and self.console_path:
                require(self.keep_path and profile_operation.path_matches(
                    self.context, self.keep_path[0], self.plan, since=self.keep_path[1]))
            # The last checkpoint and owner reads may have blocked. Check
            # the request again with no provider or store I/O left to do.
            if self.console_path:
                self.check_request()
                if dispatch is not None:
                    dispatch.before_send = lambda: self._send_budget(path)
            if phase != "applied":
                require(_now() < self.plan.expires_at)
            if phase != "initial":
                require(self._remaining() > 0)
            self._phase = "consumed"
            yield bus

    def checkpoint(self, expected, seconds):
        require(seconds == WINDOW and expected == self.baseline.model_copy(
            update={"observed_at": expected.observed_at}))
        with self._claim("initial", expected) as bus:
            start = _now()
            before = nm.boot_ms()
            path = bus.arm()
            actual, created = bus.checkpoint()
            require(path == actual and before <= created <= nm.boot_ms() and bus.owner() == self.target.owner)
            # Created is boot-relative milliseconds, not a Unix timestamp.
            # Anchor once; retain the exact raw pair and enforce both clocks.
            wall = start + timedelta(milliseconds=created - before)
            require(wall <= _now() + timedelta(milliseconds=1))
            wall = min(wall, _now())
            self._lease = Checkpoint(owner=self.target.owner, device=self.target.device,
                                     checkpoint=path, seconds=WINDOW, created=wall,
                                     expires=wall + timedelta(seconds=WINDOW))
            self._raw_lease = (path, created)
            self._phase = "armed"
            return self._lease

    def _binding(self):
        return sha256(json.dumps([self._bus_id, self._identity], sort_keys=True).encode()).hexdigest()

    def save(self, expected, profile, path, dispatch):
        require(profile == self.plan)
        with self._claim("armed", expected, path=path, dispatch=dispatch) as bus:
            require(bus.save(profile, remaining=self._remaining, observe=dispatch.call))
            self._phase = "saved"
            return True

    def reapply(self, expected, profile, path, dispatch):
        # A gap can also mean an intervening reload, even with identical
        # contents. Decline to proceed on jumps rather than infer their cause.
        require(profile == self.plan and expected.revision == profile.revision + 1
                and expected.generation == profile.generation)
        with self._claim("saved", expected, path=path, dispatch=dispatch) as bus:
            require(bus.reapply(profile, observe=dispatch.call))
            self._phase = "applied"
            return True

    @contextmanager
    def prepare_destroy(self, expected):
        with self._claim("applied", expected) as bus:
            yield lambda: bus.destroy(self._lease.checkpoint)

    def rollback(self, expected):
        with self._claim("applied", expected) as bus:
            return bus.rollback(self._lease.checkpoint)


class _Session:
    def __init__(self, context, policy, grant, authority):
        self._context, self._policy = context, policy
        self._provider = _Transport(context, grant, authority)

    def bind(self, draft) -> PlannedProfile:
        provider, context = self._provider, self._context
        require(provider.plan is None)
        record = context.ingestor.objects.get(provider.target.object_id)
        baseline = provider.read(provider.target)
        plan = profile_operation.bind(context, record, self._policy, draft, baseline=baseline)
        handler = ProfileOperation(context, self._policy, provider.target, baseline)
        require(handler.permits(plan.target) and baseline.saved == plan.before)
        provider.baseline, provider.plan = baseline, plan
        self._services(handler)
        return plan

    def _services(self, handler):
        context = self._context
        self.runs = RunService(context.database, context.settings.freshness_ttl_s, {OPERATION: handler})
        self.changes = ChangeService(context.database, self.runs, {}, profile_transport=self._provider)

    def resume_keep(self, profile, expected, raw_created, binding, path, since):
        """Only for the already verified Change. Neither Save nor Reapply can run."""
        provider = self._provider
        require(profile.target == provider.target == expected.target and expected.checkpoint
                and type(raw_created) is int and 0 < raw_created <= nm.boot_ms())
        provider.plan, provider.baseline = profile, expected
        provider._lease = expected.checkpoint
        provider._raw_lease = (expected.checkpoint.checkpoint, raw_created)
        provider.keep_path = path, since
        with provider._sample() as (_, reading):
            require(provider._binding() == binding and provider._remaining() > 0
                    and reading == expected.model_copy(update={"observed_at": reading.observed_at}))
        provider._phase = "applied"
        self._services(ProfileOperation(self._context, self._policy, profile.target))

    def inspect(self) -> Reading:
        """Independent read after interruption. Never settles or releases a hold."""
        return self._provider.inspect()

    def path(self, accepted_socket: socket.socket) -> ProfilePath:
        """Capture the actual peer, server endpoint and this exact route reply."""
        require(accepted_socket.family == socket.AF_INET and accepted_socket.type == socket.SOCK_STREAM)
        transport = read_transport(accepted_socket.getpeername()[0], accepted_socket.getsockname()[0])
        require(transport.usable)
        paths = self._context.management_path
        verdict, reply = paths.observe_with_reply(self._provider.target.host, transport)
        require(reply is not None)
        result = ProfilePath.from_reply(paths, verdict, reply)
        require(isinstance(result, ProfilePath) and result.confirmed)
        return result


def compose(context, policy, *, grant: Target, authority: Callable[[PlannedProfile], bool]):
    """Bind only a pinned, independently approved target. No default grant."""
    require(type(grant) is Target and callable(authority))
    grant = Target.model_validate(grant)
    record = context.ingestor.objects.get(grant.object_id)
    require(record and target_from(context, record, policy) == grant)
    return _Session(context, policy, grant, authority)


def inspect_after_interruption(context, original: Target) -> InspectedReading | PendingReading:
    """Reacquire a stable pair without a write grant or assuming the old active path.

    Requires retained connectivity identity and the original agent, but not a
    still-fresh preview. A remaining checkpoint never grants a lease receipt.
    """
    return _Transport(context, Target.model_validate(original), None).inspect()


def install_recovery_inspector(context) -> None:
    """No bus traffic at startup, no executor and no supplied settlement verdict."""
    require(context.changes.profile_inspector is None)
    context.changes.profile_inspector = Inspector(read=lambda target: inspect_after_interruption(context, target))
