import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams, SpawnOptionsWithoutStdio } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import type { InitializeParams, GetAccountParams, ThreadStartParams, ThreadResumeParams, TurnStartParams,
  TurnInterruptParams, ListMcpServerStatusParams, McpServerToolCallParams } from './protocol.js';

interface AppServerMethods {
  initialize: InitializeParams;
  'account/read': GetAccountParams;
  'thread/start': ThreadStartParams;
  'thread/resume': ThreadResumeParams;
  'turn/start': TurnStartParams;
  'turn/interrupt': TurnInterruptParams;
  'mcpServerStatus/list': ListMcpServerStatusParams;
  'mcpServer/tool/call': McpServerToolCallParams;
}

export class AppServer {
  private nextId = 0;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, (message?: { result?: unknown; error?: unknown }) => void>();
  private closed = false;
  readonly notifications = new EventEmitter();
  readonly exited = new AbortController();

  constructor(bin: string, args: string[], options: SpawnOptionsWithoutStdio) {
    this.child = spawn(bin, ['app-server', '--listen', 'stdio://', ...args], { ...options, detached: process.platform !== 'win32' });
    const output = createInterface({ input: this.child.stdout });
    output.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (typeof msg.method === 'string') {
        if (msg.id !== undefined) this.write({ id: msg.id, error: { code: -32601, message: 'Interactive requests are unavailable' } });
        else this.notifications.emit(msg.method, msg.params);
      } else if (typeof msg.id === 'number') {
        this.pending.get(msg.id)?.(msg);
      }
    });
    this.child.stderr.resume();
    this.child.stdin.on('error', () => undefined);
    this.child.on('error', () => this.exited.abort());
    this.child.on('exit', () => this.exited.abort());
  }

  private write(frame: object) {
    if (!this.closed && this.child.stdin.writable) this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  async request<K extends keyof AppServerMethods>(method: K, params: AppServerMethods[K], signal: AbortSignal) {
    const stop = AbortSignal.any([signal, this.exited.signal]);
    stop.throwIfAborted();
    const id = ++this.nextId;
    return new Promise<unknown>((resolve, reject) => {
      const complete = (message?: { result?: unknown; error?: unknown }) => {
        stop.removeEventListener('abort', abort);
        this.pending.delete(id);
        if (!message) reject(stop.reason ?? new Error('App Server stopped'));
        else if (message.error !== undefined) reject(new Error(`Codex App Server rejected ${method}`));
        else resolve(message.result);
      };
      const abort = () => complete();
      this.pending.set(id, complete);
      stop.addEventListener('abort', abort, { once: true });
      this.write({ id, method, params });
    });
  }

  async initialize(signal: AbortSignal) {
    const response = await this.request('initialize', { clientInfo: {
      name: 'personal-phone-assistant', title: 'Personal Phone Assistant', version: '0.1.0',
    }, capabilities: null }, signal);
    this.write({ method: 'initialized' });
    return response;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.child.stdin.end();
    if (this.child.pid && !this.exited.signal.aborted) {
      await Promise.race([once(this.child, 'exit').catch(() => undefined), delay(300)]);
      if (!this.exited.signal.aborted) {
        try {
          if (process.platform !== 'win32') process.kill(-this.child.pid, 'SIGKILL');
          else this.child.kill('SIGKILL');
        } catch { /* The process exited concurrently. */ }
      }
    }
    this.exited.abort();
  }
}
