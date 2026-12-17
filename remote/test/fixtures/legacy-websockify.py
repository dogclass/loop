"""在临时目录用发行版的 websockify 处理 HTTP、WebSocket 和 VNC 首包。"""
import pathlib
import socket
import subprocess
import sys
import tempfile
import time

try:
    import websockify.websocketproxy
except ModuleNotFoundError:
    sys.exit(77)

desktop = pathlib.Path(__file__).resolve().parents[2] / 'desktop.sh'
source = desktop.read_text().split("<<'PYTHON' &\n", 1)[1].split('\nPYTHON\n', 1)[0]

with tempfile.TemporaryDirectory() as tmp, socket.socket(socket.AF_UNIX) as rfb:
    root = pathlib.Path(tmp)
    web = root / 'web'
    web.mkdir()
    (web / 'viewer.html').write_text('test viewer')
    listener, target = str(root / 'web.sock'), str(root / 'vnc.sock')
    try:
        rfb.bind(target)
        rfb.listen()
    except PermissionError:
        sys.exit(77)
    rfb.settimeout(4)
    proc = subprocess.Popen([sys.executable, '-c', source, 'websockify', listener, target, str(web)])
    try:
        for _ in range(100):
            if pathlib.Path(listener).exists() or proc.poll() is not None:
                break
            time.sleep(.05)
        assert proc.poll() is None, proc.returncode
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(4)
            client.connect(listener)
            client.sendall(b'GET /viewer.html HTTP/1.0\r\n\r\n')
            with client.makefile('rb') as page:
                assert b'test viewer' in page.read()
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(4)
            client.connect(listener)
            client.sendall(b'GET /websockify HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\n'
                           b'Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n'
                           b'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n')
            with rfb.accept()[0] as peer:
                peer.sendall(b'RFB 003.008\n')
                data = b''
                while b'RFB 003.008\n' not in data:
                    chunk = client.recv(4096)
                    if not chunk:
                        break
                    data += chunk
                assert b'101 ' in data and b'RFB 003.008\n' in data, data
    finally:
        proc.terminate()
        proc.wait(timeout=5)
