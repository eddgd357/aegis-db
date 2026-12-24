# AegisDB 快速上手（小白版）

这份说明专为直接打开就能用准备，不用装任何额外插件。

## 1. 一键启动（最简单）
直接双击文件夹里的 **`AegisDB-Start.bat`**。
- 启动后会自动在浏览器打开监控网页（默认地址 `http://127.0.0.1:8080`）。
- 默认已开启**防断电保护**和**多人写入自动拼车合写**。
- 所有数据都会存进同目录下的 `aegis-data` 文件夹。
- 想退出时，回到黑框窗口按 `Ctrl+C`，看到“已安全退出”再关窗口。

## 2. 开启“传输加密 + 登录保护”（放到局域网或网上给朋友用）
在启动窗口里带上这两个选项即可自动生成本地安全证书并开启登录锁：
- 启动加密网页与登录口令：运行 `node aegis-start.mjs --tls --auth --open`
- 若你已经有正式证书：运行 `node aegis-start.mjs --key 你的私钥文件 --cert 你的证书文件 --auth`
- 如需同时打开兼容快速连接通道：再加上 `--resp-port 6379`（开启 `--tls` 时该通道也会自动全程加密）。

## 3. 跑“真强杀断电耐力实测”
这会不断启动独立子程序往里猛写数据、每写确认一笔就在外部账本记下，然后**随机强行杀掉写入程序**、重启检查有没有丢任何一笔确认过的数据：
- 快速 5 轮强杀验证：运行 `node benchmarks/crash-endurance.mjs --cycles 5`
- 长时间连续耐力实测（比如连跑 4 小时）：运行 `node benchmarks/crash-endurance.mjs --duration-sec 14400 --report logs/endurance.json`

## 4. 试玩小游戏后台示例
运行 `node examples/game-backend/server.mjs`，具体说明见 `examples/game-backend/README.md`。
- 已支持双方互换装备/金币、防重复扣款唯一编号、好友公会防断电保存、超时自动判离线、以及可选登录保护。

## 5. 哪些写入能抗崩溃或断电
- 显式设置 **`syncOnWrite: true`** 后，已确认的 **LSM KV** 和 **TSDB** 写入会通过 WAL 持久化，进程崩溃后可恢复；实际断电保护仍取决于操作系统和硬盘是否正确执行同步写。
- 直接调用 **`LSMStore.open()` 默认是 `syncOnWrite: false`**，需要抗崩溃写入时必须显式设为 `true`。本项目的 **`aegis-start.mjs` 启动器已经显式设为 `true`**，并开启拼车合写。
- 辅助索引 **BM25、Graph、HNSW、RTree** 是在 **`close()` / `checkpoint()`** 时保存。突然 `SIGKILL` 或断电可能丢失尚未 checkpoint 的辅助索引写入；重要数据应同时镜像到 WAL 持久化的 LSM，再从镜像重建。`examples/game-backend/` 就用这种方式保存好友和公会等社交状态。
- 想安全退出启动器，请按 `Ctrl+C` 并等待“已安全退出”，让辅助索引完成保存。

## 6. TLS 证书与数据目录
- `node aegis-start.mjs --tls` 自动生成证书时，需要系统已安装并可在命令行运行 **`openssl`**。
- 使用 **`--key 私钥文件 --cert 证书文件`** 提供现成证书时，直接读取证书，不需要 `openssl`。
- 两种入口的 LSM 目录不同：CLI 的 **`--data ./dir`** 直接在 `./dir` 打开 LSM（TSDB 在 `./dir/tsdb`）；**`AegisEngine.open('./dir')`** 则把 LSM 放在 **`./dir/lsm`**（TSDB 同样在 `./dir/tsdb`）。迁移数据时要按实际布局选择目录。

## 7. RESP、SQL 与 Raft 的实际边界
- **RESP** 是嵌入式引擎的 **JSON+base64 兼容层**，所有命令经过**单个串行队列**。`MULTI` / `EXEC` 只是排队执行，**不是原子事务**，不提供整体回滚或全有全无语义。
- **SQL** 每次执行**单条语句**。需要多条语句组成事务时，请使用 JavaScript MVCC API：`beginTransaction()`、事务内读写，以及 `commit()` / `rollback()`。
- **Raft / Multi-Raft** 是使用虚拟时间和故障注入的**进程内模拟器**，用于确定性地测试共识与事务逻辑；它不是多主机网络共识实现，也不会把多个进程组成真实分布式集群。
