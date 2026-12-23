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
