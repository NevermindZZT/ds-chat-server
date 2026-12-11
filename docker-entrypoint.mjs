import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, chown, lstat, mkdir, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 运行容器内 node 用户的固定 uid/gid（官方 node 镜像均为 1000）。 */
const NODE_UID = 1000
const NODE_GID = 1000

const dataDir = path.resolve(process.env.DATA_DIR ?? '/data')
await mkdir(dataDir, { recursive: true })

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
if (isRoot) {
  /**
   * 旧版本镜像以 root 写数据卷，升级后 USER node 会因目录归属无法打开 SQLite。
   * 启动时把整个数据目录修正为 node 归属，再降权运行服务。
   */
  const repairOwnership = async (target) => {
    let info
    try {
      info = await lstat(target)
    } catch {
      return
    }
    try {
      if (info.uid !== NODE_UID || info.gid !== NODE_GID) {
        await chown(target, NODE_UID, NODE_GID)
      }
    } catch {
      // 单个条目失败不阻断其他文件；服务启动后 SQLite 会给出明确错误。
    }
    if (!info.isDirectory()) {
      return
    }
    let entries
    try {
      entries = await readdir(target)
    } catch {
      return
    }
    for (const entry of entries) {
      await repairOwnership(path.join(target, entry))
    }
  }
  await repairOwnership(dataDir)
  try {
    process.setgid(NODE_GID)
    process.setuid(NODE_UID)
  } catch {
    // 容器没有 CAP_SETUID/SETGID 时保持当前用户继续尝试启动。
  }
}

try {
  await access(dataDir, constants.W_OK)
} catch {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'unknown'
  process.stderr.write(
    `DATA_DIR ${dataDir} is not writable by uid ${uid}; run the container as root so ownership can be repaired, or chown the volume.\n`
  )
  process.exit(1)
}

const args = process.argv.slice(2)
if (args.length === 0) {
  const root = path.dirname(fileURLToPath(import.meta.url))
  await import(pathToFileURL(path.join(root, 'dist-server', 'server.mjs')).href)
} else {
  // 保留 docker run <image> <command> 的调试能力，并把停止信号转给子进程。
  const child = spawn(args[0], args.slice(1), { stdio: 'inherit' })
  child.on('error', (error) => {
    process.stderr.write(`${error.message}\n`)
    process.exit(127)
  })
  child.on('exit', (code, signal) => {
    process.exit(code ?? (signal ? 1 : 0))
  })
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(signal, () => {
      try {
        child.kill(signal)
      } catch {
        // 子进程已退出时忽略。
      }
    })
  }
}
