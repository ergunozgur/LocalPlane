"""Use a shorter idle shutdown poll for short-lived fixture servers.

Keep the real serve_in_thread, request handling and socket timeouts. The default
half-second poll can otherwise be paid once per server at fixture teardown.
"""

from localplane.agent.server import AgentServer
from localplane.helper.server import HelperServer

_POLL_INTERVAL = 0.05


class FixtureAgentServer(AgentServer):
    def serve_forever(self, poll_interval: float = _POLL_INTERVAL) -> None:
        super().serve_forever(poll_interval=poll_interval)


class FixtureHelperServer(HelperServer):
    def serve_forever(self, poll_interval: float = _POLL_INTERVAL) -> None:
        super().serve_forever(poll_interval=poll_interval)
