// 象棋复盘 · 云托管引擎服务
// 薄 HTTP 层，包裹 Pikafish(UCI)。单引擎实例 + 任务串行队列(UCI 有状态，一次只跑一个搜索)。
// 依赖：环境里有可执行的 pikafish（同目录或 PATH）+ pikafish.nnue。
// 无任何硬编码密钥；DeepSeek key 若用走环境变量 DEEPSEEK_API_KEY。

const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const PORT = process.env.PORT || 80;
const ENGINE = process.env.PIKAFISH_PATH || path.join(__dirname, 'pikafish');
const DEFAULT_MOVETIME = 1500;   // ms，单步分析默认思考时长
const MAX_MOVETIME = 8000;
const HASH_MB = parseInt(process.env.ENGINE_HASH_MB || '128', 10);
const THREADS = parseInt(process.env.ENGINE_THREADS || '2', 10);

// ---------- 引擎封装：一条 UCI 长连接 + 串行队列 ----------
class Engine {
  constructor(bin) {
    this.bin = bin;
    this.proc = null;
    this.buf = '';
    this.listeners = [];   // 逐行回调
    this.ready = false;
    this.queue = Promise.resolve();  // 串行化
  }

  start() {
    if (!fs.existsSync(this.bin)) throw new Error('引擎不存在: ' + this.bin);
    this.proc = spawn(this.bin, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout.on('data', (d) => this._onData(d));
    this.proc.stderr.on('data', (d) => console.error('[pika-stderr]', d.toString().trim()));
    this.proc.on('exit', (code) => { console.error('[pika] exited code=' + code); this.ready = false; });
    return this._init();
  }

  _onData(chunk) {
    this.buf += chunk.toString();
    let idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).replace(/\r$/, '');
      this.buf = this.buf.slice(idx + 1);
      for (const cb of this.listeners) cb(line);
    }
  }

  send(cmd) { this.proc.stdin.write(cmd + '\n'); }

  // 发命令并等某个终止行(谓词)出现，途中把每行喂给 onLine
  _await(sendCmd, isDone, onLine, timeoutMs) {
    return new Promise((resolve, reject) => {
      const lines = [];
      const timer = timeoutMs ? setTimeout(() => { cleanup(); reject(new Error('引擎超时')); }, timeoutMs) : null;
      const cb = (line) => {
        lines.push(line);
        if (onLine) onLine(line);
        if (isDone(line)) { cleanup(); resolve(lines); }
      };
      const cleanup = () => { if (timer) clearTimeout(timer); this.listeners = this.listeners.filter((x) => x !== cb); };
      this.listeners.push(cb);
      if (sendCmd) this.send(sendCmd);
    });
  }

  async _init() {
    await this._await('uci', (l) => l === 'uciok', null, 8000);
    this.send(`setoption name Threads value ${THREADS}`);
    this.send(`setoption name Hash value ${HASH_MB}`);
    await this._await('isready', (l) => l === 'readyok', null, 8000);
    this.ready = true;
    console.log('[pika] ready');
  }

  // 串行执行一个分析任务
  analyze({ fen, moves, movetime }) {
    const job = this.queue.then(() => this._analyze({ fen, moves, movetime }));
    // 无论成功失败都让队列继续
    this.queue = job.catch(() => {});
    return job;
  }

  async _analyze({ fen, moves, movetime }) {
    if (!this.ready) throw new Error('引擎未就绪');
    const mt = Math.min(Math.max(parseInt(movetime || DEFAULT_MOVETIME, 10), 200), MAX_MOVETIME);
    // 组 position 命令
    let pos;
    if (fen && fen !== 'startpos') pos = `position fen ${fen}`;
    else pos = 'position startpos';
    if (moves && moves.length) pos += ' moves ' + moves.join(' ');
    this.send(pos);
    await this._await('isready', (l) => l === 'readyok', null, 4000);

    let last = { depth: 0, scoreCp: null, mate: null, pv: [] };
    const lines = await this._await(`go movetime ${mt}`, (l) => l.startsWith('bestmove'), (l) => {
      if (l.startsWith('info') && l.includes(' pv ')) {
        const d = /\bdepth (\d+)/.exec(l);
        const cp = /\bscore cp (-?\d+)/.exec(l);
        const mate = /\bscore mate (-?\d+)/.exec(l);
        const pv = / pv (.+)$/.exec(l);
        last = {
          depth: d ? +d[1] : last.depth,
          scoreCp: cp ? +cp[1] : (mate ? null : last.scoreCp),
          mate: mate ? +mate[1] : (cp ? null : last.mate),
          pv: pv ? pv[1].trim().split(/\s+/) : last.pv,
        };
      }
    }, mt + 5000);

    const bmLine = lines.find((l) => l.startsWith('bestmove')) || '';
    const bestmove = (bmLine.split(/\s+/)[1] || '').trim();
    // 分数是站在“该走子方”视角；换算成先手(红)视角由前端按轮到谁走处理，这里原样返回
    const winrate = last.mate != null
      ? (last.mate > 0 ? 99 : 1)
      : (last.scoreCp != null ? cpToWin(last.scoreCp) : 50);
    return {
      bestmove: bestmove === '(none)' ? null : bestmove,
      scoreCp: last.scoreCp,
      mate: last.mate,
      depth: last.depth,
      pv: last.pv,
      winrate,       // 0~100，站在该走子方视角
    };
  }
}

// cp -> 胜率(0~100)。象棋 cp 尺度与国象略异，这里作显示用的经验 sigmoid。
function cpToWin(cp) {
  const w = 1 / (1 + Math.pow(10, -cp / 400));
  return Math.round(w * 1000) / 10;
}

// ---------- HTTP ----------
const engine = new Engine(ENGINE);

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => resolve(b));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
      return sendJSON(res, 200, { ok: true, ready: engine.ready });
    }
    if (req.method === 'POST' && req.url.startsWith('/analyze')) {
      const raw = await readBody(req);
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch (e) { return sendJSON(res, 400, { error: 'JSON 解析失败' }); }
      // 边界校验：fen 是字符串、moves 是字符串数组
      const fen = typeof body.fen === 'string' ? body.fen.slice(0, 200) : 'startpos';
      const moves = Array.isArray(body.moves) ? body.moves.filter((m) => typeof m === 'string' && /^[a-i]\d[a-i]\d$/.test(m)).slice(0, 400) : [];
      const movetime = body.movetime;
      const out = await engine.analyze({ fen, moves, movetime });
      return sendJSON(res, 200, out);
    }
    sendJSON(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('[http] error', e);
    sendJSON(res, 500, { error: String(e.message || e) });
  }
});

engine.start()
  .then(() => server.listen(PORT, () => console.log('象棋引擎服务已监听 :' + PORT)))
  .catch((e) => { console.error('引擎启动失败:', e); process.exit(1); });
