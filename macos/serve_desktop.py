"""Serve UtaLoop on the listening socket owned by the macOS app."""

import os
import select
import socket
import sys
from functools import partial
from pathlib import Path
from threading import Thread

from pipeline.api import Api
from pipeline.serve import BoundedHTTPServer, RangeHandler


def watch_parent(pid: int) -> None:
    events = select.kqueue()
    try:
        if os.getppid() != pid:
            raise RuntimeError("UtaLoop exited during startup")
        change = select.kevent(pid, filter=select.KQ_FILTER_PROC,
                                flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                                fflags=select.KQ_NOTE_EXIT)
        events.control([change], 0)
        if os.getppid() != pid:
            raise RuntimeError("UtaLoop exited during startup")
    except BaseException:
        events.close()
        raise

    def wait() -> None:
        try:
            events.control(None, 1)
        finally:
            os._exit(0)

    Thread(target=wait, daemon=True).start()


def site_server(listener: socket.socket, root: Path, music_port: int, token: str,
                dictionary: str | None) -> BoundedHTTPServer:
    address = listener.getsockname()
    if (listener.family != socket.AF_INET or address[0] != "127.0.0.1" or not address[1]
            or listener.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_STREAM):
        raise ValueError("UtaLoop requires a bound IPv4 loopback stream socket")
    # Darwin does not expose SO_ACCEPTCONN through getsockopt. Reassert listen
    # on the inherited descriptor without releasing or rebinding the address.
    listener.listen(BoundedHTTPServer.max_connections)

    class DesktopHandler(RangeHandler):
        api = Api(dictionary)
        music_bridge = token

    DesktopHandler.music_port = music_port
    handler = partial(DesktopHandler, directory=str(root / "web"))
    return BoundedHTTPServer(address, handler, listener=listener)


def main() -> None:
    from unidic_lite import DICDIR

    watch_parent(int(os.environ["UTALOOP_DESKTOP_PID"]))
    # Foundation maps the host's listener to stdin. The host also retains its
    # own descriptor until the WebView has been torn down.
    with socket.socket(fileno=os.dup(sys.stdin.fileno())) as listener:
        with site_server(listener, Path(__file__).resolve().parent,
                         int(os.environ["UTALOOP_DESKTOP_MUSIC_PORT"]), os.environ["UTALOOP_DESKTOP_TOKEN"],
                         DICDIR) as server:
            print("UTALOOP_SITE_READY", flush=True)
            server.serve_forever()


if __name__ == "__main__":
    main()
