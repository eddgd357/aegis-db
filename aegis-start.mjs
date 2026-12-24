#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AegisEngine } from './src/engine/aegis-engine.mjs';
import { RBAC } from './src/security/rbac.mjs';
import { generateSelfSignedCert } from './src/security/tls.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

export function parseLaunchArgs(argv) {
  const opts = {
    dataDir: path.join(ROOT, 'aegis-data'),
    host: '127.0.0.1',
    httpPort: 8080,
    respPort: 0, // disabled unless specified
    tls: false,
    certDir: null,
    keyPath: null,
    certPath: null,
    auth: false,
    openBrowser: false,
    selfTest: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--data-dir') opts.dataDir = path.resolve(argv[++i]);
    else if (a === '--host') opts.host = argv[++i];
    else if (a === '--port') opts.httpPort = Number.parseInt(argv[++i], 10);
    else if (a === '--resp-port') opts.respPort = Number.parseInt(argv[++i], 10);
    else if (a === '--tls') opts.tls = true;
    else if (a === '--key') { opts.keyPath = path.resolve(argv[++i]); opts.tls = true; }
    else if (a === '--cert') { opts.certPath = path.resolve(argv[++i]); opts.tls = true; }
    else if (a === '--cert-dir') opts.certDir = path.resolve(argv[++i]);
    else if (a === '--auth') opts.auth = true;
    else if (a === '--open') opts.openBrowser = true;
    else if (a === '--self-test') opts.selfTest = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node aegis-start.mjs [--port 8080] [--resp-port 6379] [--data-dir ./aegis-data] [--tls] [--key file --cert file] [--auth] [--open] [--self-test]');
      process.exit(0);
    } else {
      throw new RangeError(`Unknown option: ${a}`);
    }
  }
  return opts;
}

function openBrowserUrl(url) {
  if (process.platform === 'win32') {
    execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true }, () => undefined);
  } else if (process.platform === 'darwin') {
    execFile('open', [url], () => undefined);
  } else {
    execFile('xdg-open', [url], () => undefined);
  }
}

export async function startAegisApp(options = {}) {
  const dataDir = path.resolve(options.dataDir ?? path.join(ROOT, 'aegis-data'));
  fs.mkdirSync(dataDir, { recursive: true });

  let tlsConfig = null;
  if (options.tls) {
    if (Boolean(options.keyPath) !== Boolean(options.certPath)) {
      throw new TypeError('Provide both --key and --cert together, or omit both to auto-generate a local certificate');
    }
    if (options.keyPath && options.certPath) {
      tlsConfig = { keyPath: options.keyPath, certPath: options.certPath };
    } else {
      const certDir = options.certDir ?? path.join(dataDir, 'tls');
      const generated = generateSelfSignedCert(certDir, { commonName: options.host ?? 'localhost' });
      tlsConfig = { keyPath: generated.keyPath, certPath: generated.certPath };
    }
  }

  let rbac = null;
  let adminToken = null;
  let adminPassword = null;
  if (options.auth) {
    const tokenSecret = process.env.AEGIS_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
    adminPassword = process.env.AEGIS_ADMIN_PASSWORD || crypto.randomBytes(12).toString('base64url');
    rbac = new RBAC({ tokenSecret });
    await rbac.createUser('admin', adminPassword, [], {
      permissions: ['*'],
    });
    adminToken = await rbac.authenticate('admin', adminPassword);
  }

  const engine = await AegisEngine.open(dataDir, {
    syncOnWrite: true,
    groupCommit: true,
    lsm: {
      syncOnWrite: true,
      groupCommit: true,
    },
    ...(rbac ? { rbac } : {}),
  });

  let httpServer;
  let respServer = null;
  try {
    httpServer = await engine.startHttp({
      port: options.httpPort ?? 8080,
      host: options.host ?? '127.0.0.1',
      ...(tlsConfig ? { tls: tlsConfig } : {}),
      ...(rbac ? { rbac } : {}),
    });

    if (options.respPort && options.respPort > 0) {
      respServer = await engine.startResp({
        port: options.respPort,
        host: options.host ?? '127.0.0.1',
        ...(tlsConfig ? { tls: tlsConfig } : {}),
        ...(rbac ? { rbac } : {}),
      });
    }
  } catch (error) {
    await engine.close().catch(() => undefined);
    throw error;
  }

  const formatUrlHost = (host) => (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host);
  const scheme = tlsConfig ? 'https' : 'http';
  const url = `${scheme}://${formatUrlHost(httpServer.host)}:${httpServer.port}`;
  const respUrl = respServer ? `${tlsConfig ? 'rediss' : 'redis'}://${formatUrlHost(respServer.host)}:${respServer.port}` : null;

  return {
    engine,
    httpServer,
    respServer,
    url,
    respUrl,
    tlsEnabled: Boolean(tlsConfig),
    authEnabled: Boolean(rbac),
    adminToken,
    adminPassword,
    dataDir,
    async close() {
      await engine.close();
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const opts = parseLaunchArgs(process.argv.slice(2));
  startAegisApp(opts).then(async (app) => {
    console.log('');
    console.log('====================================================');
    console.log('  AegisDB 已启动（防断电保护与拼车合写已开启）');
    console.log('====================================================');
    console.log(`  监控网页与查询地址 : ${app.url}`);
    if (app.respUrl) {
      console.log(`  快速连接通道地址   : ${app.respUrl}`);
    }
    console.log(`  数据存放文件夹     : ${app.dataDir}`);
    console.log(`  传输加密           : ${app.tlsEnabled ? '已开启（本地安全证书）' : '未开启（仅限本机试用）'}`);
    console.log(`  登录口令保护       : ${app.authEnabled ? '已开启' : '未开启（仅限本机试用）'}`);
    console.log('  WAL 崩溃持久化     : syncOnWrite: true 时覆盖 LSM KV 与 TSDB；本启动器已显式开启');
    console.log('  直接打开 LSM      : LSMStore.open() 默认 syncOnWrite: false，抗崩溃写入需显式设为 true');
    console.log('  辅助索引持久化     : BM25/Graph/HNSW/RTree 在 close()/checkpoint() 保存；SIGKILL/断电可丢未检查点写入');
    console.log('  辅助索引镜像       : 重要辅助数据需镜像到 LSM 才能从 WAL 重建（示例：examples/game-backend/）');
    console.log('  TLS 证书要求       : --tls 自动生成需要系统 openssl；提供 --key + --cert 时不需要');
    console.log("  目录布局           : CLI --data ./dir 直接使用 ./dir；AegisEngine.open('./dir') 使用 ./dir/lsm");
    console.log('  RESP 边界          : JSON+base64 兼容层、单个串行队列；MULTI/EXEC 非原子');
    console.log('  SQL 边界           : 单语句执行；多语句事务请使用 JavaScript MVCC API');
    console.log('  Raft 边界          : Raft/Multi-Raft 是进程内模拟器，不是多主机网络共识');
    if (app.adminToken) {
      console.log(`  本次临时管理口令   : ${app.adminToken}`);
      console.log('  口令有效期提示     : 默认 1 小时有效；到期可重启刷新或提前设置 AEGIS_ADMIN_PASSWORD');
    }
    console.log('  停止方法           : 按 Ctrl+C 安全退出');
    console.log('====================================================');
    console.log('');

    if (opts.selfTest) {
      try {
        const authOpt = app.adminToken ? { token: app.adminToken } : {};
        await app.engine.put('selftest:ping', 'ok', authOpt);
        const v = await app.engine.get('selftest:ping', authOpt);
        if (v?.toString('utf8') !== 'ok') {
          throw new Error('Self-test roundtrip failed');
        }
        console.log('自检通过：读写与安全退出均正常。');
      } finally {
        await app.close();
      }
      return;
    }

    if (opts.openBrowser) {
      openBrowserUrl(app.url);
    }

    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      console.log('\n正在安全保存数据并退出，请稍候...');
      await app.close();
      console.log('已安全退出。');
      process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  }).catch((err) => {
    console.error('启动失败:', err?.message || err);
    process.exit(1);
  });
}
