#!/usr/bin/env python3
"""Servidor FALSO de IA para os testes (nenhuma chave real, nada sai do computador).

Imita, em http://127.0.0.1:PORTA/v1:
  - Anthropic: POST /messages (SSE, bloco de raciocínio com assinatura, tool_use)
  - OpenAI:    POST /chat/completions (SSE, tool_calls)
  - ambos:     GET /models

Chave aceita: sk-test-ok-123456 (qualquer outra → 401). O log em LOG registra
o caminho, se a chave estava certa e o corpo do pedido, nunca a chave.

Roteiro pela última mensagem do usuário:
  "abr..."   → search_computer → open_item(ref do 1º resultado) → texto final
  "procur..."→ search_computer(termo) → texto com os nomes recebidos
  "leia ..." → read_text_file(path) → texto com o tamanho recebido
  "lento"    → manda os cabeçalhos e fica em silêncio (testa o tempo limite)
  outro      → texto em Markdown, em pedaços, devagar (testa o streaming)
"""
import json
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

KEY = 'sk-test-ok-123456'
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 18765
LOG = sys.argv[2] if len(sys.argv) > 2 else '/dev/stderr'

TEXT = ('Olá! Esta é uma **resposta de teste** do servidor falso.\n\n'
        'Ela tem uma lista:\n\n- item *um*\n- item `dois`\n\n'
        '```\nprint("código")\n```\n\nFim da resposta.')


def log(entry):
    with open(LOG, 'a') as f:
        f.write(json.dumps(entry, ensure_ascii=False) + '\n')


def chunks(s, n=12):
    step = max(1, len(s) // n)
    return [s[i:i + step] for i in range(0, len(s), step)]


class H(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *a):
        pass

    def _auth(self):
        k = self.headers.get('x-api-key') or (self.headers.get('Authorization') or '').replace('Bearer ', '')
        return k == KEY

    def _json(self, code, obj):
        b = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def _sse_start(self):
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Cache-Control', 'no-cache')
        self.send_header('Connection', 'close')
        self.end_headers()
        self.close_connection = True

    def _send(self, event, data):
        if event:
            self.wfile.write(f'event: {event}\n'.encode())
        self.wfile.write(f'data: {json.dumps(data, ensure_ascii=False)}\n\n'.encode())
        self.wfile.flush()

    def do_GET(self):
        ok = self._auth()
        log({'method': 'GET', 'path': self.path, 'auth': 'ok' if ok else 'bad'})
        if not ok:
            return self._json(401, {'type': 'error', 'error': {'type': 'authentication_error', 'message': 'invalid key ' + (self.headers.get('x-api-key') or '')}})
        if self.path.startswith('/v1/models'):
            return self._json(200, {'data': [{'id': 'fake-claude'}, {'id': 'fake-mini'}]})
        self._json(404, {'error': {'message': 'not found'}})

    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        body = json.loads(self.rfile.read(n) or b'{}')
        ok = self._auth()
        log({'method': 'POST', 'path': self.path, 'auth': 'ok' if ok else 'bad',
             'version': self.headers.get('anthropic-version'), 'body': body})
        if not ok:
            # como a OpenAI: a mensagem traz parte da chave (o cliente não pode mostrar)
            return self._json(401, {'error': {'message': 'Incorrect API key provided: ' + (self.headers.get('x-api-key') or self.headers.get('Authorization') or ''), 'type': 'authentication_error'}})
        if body.get('model') == 'nao-existe':
            return self._json(404, {'error': {'message': 'model not found'}})
        plan = self._plan(body)
        if self.path.endswith('/messages'):
            self._anthropic(plan)
        else:
            self._openai(plan)

    # ---- roteiro ----------------------------------------------------------

    def _plan(self, body):
        msgs = body.get('messages', [])
        first_user = ''
        last = msgs[-1] if msgs else {}
        # a pergunta mais recente em texto
        for m in reversed(msgs):
            if m.get('role') != 'user':
                continue
            c = m.get('content')
            if isinstance(c, str):
                first_user = c
                break
            texts = [b.get('text', '') for b in c if b.get('type') == 'text']
            if texts:
                first_user = texts[-1]
                break
        # último resultado de ferramenta
        result = None
        if last.get('role') == 'tool':
            result = last.get('content')
        elif last.get('role') == 'user' and isinstance(last.get('content'), list):
            for b in last['content']:
                if b.get('type') == 'tool_result':
                    c = b.get('content')
                    result = c if isinstance(c, str) else json.dumps(c)
        res = None
        if result:
            try:
                res = json.loads(result)
            except Exception:
                res = {'raw': result}
        q = first_user.lower()
        if 'lento' in q and not res:
            return ('slow',)
        if res is not None:
            if 'error' in res:
                return ('text', f'A ferramenta avisou: {res["error"]}')
            if 'installed' in res:
                return ('text', f'Pronto, {res.get("name", "o programa")} foi instalado.' if res['installed'] else 'Não instalei.')
            if 'results' in res and q.startswith('instal'):
                pick = [r for r in res['results'] if not r.get('installed')]
                if pick:
                    return ('tool', 'install_software', {'ref': pick[0]['ref']})
                return ('text', 'Já está instalado.')
            if 'opened' in res:
                return ('text', 'Pronto, abri para você.' if res['opened'] else 'Tudo bem, não abri.')
            if 'results' in res:
                names = ', '.join(r['name'] for r in res['results'][:5]) or 'nada'
                if q.startswith('abr') and res['results']:
                    return ('tool', 'open_item', {'ref': res['results'][0]['ref']})
                return ('text', f'Encontrei: {names}.')
            if 'content' in res:
                return ('text', f'Li o arquivo: {len(res["content"])} caracteres.')
            if 'entries' in res:
                return ('text', f'A pasta tem {len(res["entries"])} itens.')
            return ('text', 'Ok.')
        if q.startswith('abr'):
            return ('tool', 'search_computer', {'query': q.split(' ', 1)[1] if ' ' in q else q, 'kinds': ['apps']})
        if q.startswith('instal'):
            return ('tool', 'search_software', {'query': q.split(' ', 1)[1] if ' ' in q else q})
        if q.startswith('procur'):
            return ('tool', 'search_computer', {'query': q.split(' ', 1)[1] if ' ' in q else q})
        if q.startswith('leia'):
            return ('tool', 'read_text_file', {'path': first_user.split(' ', 1)[1]})
        return ('text', TEXT)

    # ---- Anthropic ----------------------------------------------------------

    def _anthropic(self, plan):
        self._sse_start()
        if plan[0] == 'slow':
            time.sleep(60)
            return
        self._send('message_start', {'type': 'message_start', 'message': {'id': 'msg_fake', 'type': 'message', 'role': 'assistant', 'content': [], 'model': 'fake'}})
        # raciocínio com assinatura (o cliente tem de devolver igual)
        self._send('content_block_start', {'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'thinking', 'thinking': ''}})
        self._send('content_block_delta', {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'thinking_delta', 'thinking': 'O usuário quer uma resposta; vou pensar no que dizer.'}})
        self._send('content_block_delta', {'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'signature_delta', 'signature': 'SIG123'}})
        self._send('content_block_stop', {'type': 'content_block_stop', 'index': 0})
        self._send(None, {'type': 'ping'})
        if plan[0] == 'text':
            self._send('content_block_start', {'type': 'content_block_start', 'index': 1, 'content_block': {'type': 'text', 'text': ''}})
            for c in chunks(plan[1]):
                self._send('content_block_delta', {'type': 'content_block_delta', 'index': 1, 'delta': {'type': 'text_delta', 'text': c}})
                time.sleep(0.12)
            self._send('content_block_stop', {'type': 'content_block_stop', 'index': 1})
            stop = 'end_turn'
        else:
            _, name, args = plan
            self._send('content_block_start', {'type': 'content_block_start', 'index': 1, 'content_block': {'type': 'text', 'text': ''}})
            self._send('content_block_delta', {'type': 'content_block_delta', 'index': 1, 'delta': {'type': 'text_delta', 'text': 'Vou verificar.'}})
            self._send('content_block_stop', {'type': 'content_block_stop', 'index': 1})
            self._send('content_block_start', {'type': 'content_block_start', 'index': 2, 'content_block': {'type': 'tool_use', 'id': f'toolu_{name}_{int(time.time()*1000)}', 'name': name, 'input': {}}})
            j = json.dumps(args, ensure_ascii=False)
            for i in range(0, len(j), 7):
                self._send('content_block_delta', {'type': 'content_block_delta', 'index': 2, 'delta': {'type': 'input_json_delta', 'partial_json': j[i:i + 7]}})
            self._send('content_block_stop', {'type': 'content_block_stop', 'index': 2})
            stop = 'tool_use'
        self._send('message_delta', {'type': 'message_delta', 'delta': {'stop_reason': stop}, 'usage': {'output_tokens': 10}})
        self._send('message_stop', {'type': 'message_stop'})

    # ---- OpenAI -------------------------------------------------------------

    def _openai(self, plan):
        self._sse_start()
        if plan[0] == 'slow':
            time.sleep(60)
            return
        base = {'id': 'chatcmpl-fake', 'object': 'chat.completion.chunk', 'model': 'fake'}
        for c in ['Analisando ', 'o pedido.']:
            self._send(None, {**base, 'choices': [{'index': 0, 'delta': {'reasoning': c}, 'finish_reason': None}]})
            time.sleep(0.1)
        if plan[0] == 'text':
            for c in chunks(plan[1]):
                self._send(None, {**base, 'choices': [{'index': 0, 'delta': {'content': c}, 'finish_reason': None}]})
                time.sleep(0.12)
            self._send(None, {**base, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]})
        else:
            _, name, args = plan
            j = json.dumps(args, ensure_ascii=False)
            self._send(None, {**base, 'choices': [{'index': 0, 'delta': {'tool_calls': [{'index': 0, 'id': f'call_{name}', 'type': 'function', 'function': {'name': name, 'arguments': ''}}]}, 'finish_reason': None}]})
            for i in range(0, len(j), 7):
                self._send(None, {**base, 'choices': [{'index': 0, 'delta': {'tool_calls': [{'function': {'arguments': j[i:i + 7]}}]}, 'finish_reason': None}]})
            self._send(None, {**base, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'tool_calls'}]})
        self.wfile.write(b'data: [DONE]\n\n')
        self.wfile.flush()


if __name__ == '__main__':
    ThreadingHTTPServer.daemon_threads = True
    ThreadingHTTPServer(('127.0.0.1', PORT), H).serve_forever()
