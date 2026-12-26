# -*- coding: utf-8 -*-
"""Локальный HTTP-сервер для приложения «АгроСпектр»."""
import argparse
import http.server
import os
import socketserver
import sys
import threading
import webbrowser

APP_DIR = os.path.dirname(os.path.abspath(__file__))


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=APP_DIR, **kwargs)

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def log_message(self, fmt, *args):
        pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--port', type=int, default=8765)
    ap.add_argument('--no-browser', action='store_true')
    args = ap.parse_args()
    port = args.port
    httpd = None
    for p in range(port, port + 20):
        try:
            httpd = socketserver.ThreadingTCPServer(('127.0.0.1', p), Handler)
            port = p
            break
        except OSError:
            continue
    if httpd is None:
        print('Не удалось найти свободный порт', file=sys.stderr)
        return 1
    url = f'http://127.0.0.1:{port}/index.html'
    print('Приложение «АгроСпектр» запущено:', url)
    print('Для остановки закройте это окно или нажмите Ctrl+C.')
    if not args.no_browser:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print('\nОстановлено.')
    finally:
        httpd.server_close()
    return 0


if __name__ == '__main__':
    sys.exit(main())
