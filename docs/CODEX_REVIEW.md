# Token Monitor 独立 QA 与性能审查

## 最终 QA 签核 · 第四轮 · 2026-12-08

**CHANGES REQUIRED。** 指定的九个文件 **123/123 通过**，上一轮的 13 个失败全部转绿。Claude/Codex 索引增删、事件压力、切换时延及面板关闭后的资源释放均有实测改善。一份合法检查点把 **90 个输出 token 记成 150 个**。同一 Claude 消息跨回填边界时，顺序读取为 **66.7 tok/s**，完成回填后显示 **200 tok/s**。这两处差异都能用单文件、无并发写入的合成记录复现。

### 发布决定的依据

指定的 123 个原生测试与以下六项补充检查分开统计。补充检查使用生产 Engine、FileStore、适配器和 snapshot，以实际临时文件及 JSON 往返的检查点作为输入。对照组使用相同的逻辑记录连续读取。两次独立运行得到相同的五组数值差异，增长尾段的三次耗时也均超过预算。未发现 P0。

| 等级 | 生产路径与复现 | 实际结果 | 根因与修复验收 |
|---|---|---|---|
| **P1** | Claude 的 IDs-only 检查点。相同消息先报 80，隔 720 KiB 工具结果后报 20，恢复后报 90 | 连续读取总输出 **90**，恢复后 **150** | 近窗命中 20 就从待恢复 ID 集合删除，历史扫描由此漏掉已经记账的最大值 80。须对所请求 ID 恢复各桶已计最大值，覆盖近窗较小、远处较大的情形。见 `src/resolver.ts:758`、`:775`、`:780`。 |
| **P1** | 同一次 Claude 请求的两条内容块在分界两侧。请求开始于 −6 s，−4 s 报 200，−2 s 报 400 | 两种读法均得 400 out。顺序读的 live / LAST_TURN / peak 为 **66.7 / 100 / 100**，分片完成后为 **200 / null / null** | 历史解析器看到了先读的尾部 ID，把历史块当作重复并清除待配对请求时间。随后重放尾段时，历史状态已偏离顺序读取。须让历史解析器独立到达分界，再用其完整状态处理尾部。见 `src/adapters/claude.ts:160`、`:184`、`src/resolver.ts:748`、`:955`。 |
| **P1** | 四个 step、两个流组成连续工作区轮次。原样保存并由新 Engine 立即恢复，期间文件与时钟均未改变 | 总输出始终为 520，LAST_TURN 从 **130 降至 40 tok/s** | StreamRates 产生了多个 turn segment，但 FileStore 持久化及读取只传最后一轮摘要，跨流连接所需的早段消失。将 segment 完整传过检查点边界，再用同一 workspace 验收。见 `src/streamrates.ts:438`、`src/resolver.ts:807`、`:1012`。 |
| **P1** | 7 秒内 1,400 个不同结束时刻，前 376 条的输出较高。用当前版本自写检查点重启 | 总输出 **25,280** 正确，live 从 **3,611.4 降至 2,000 tok/s**。落盘仅 1,024 条窗口记录，本文件检查点为 37,838 B | 持久化窗口时硬截取最新 1,024 行。应用可精确还原当前窗口及边缘贡献的紧凑表示，或从有界状态和文件中重建。见 `src/streamrates.ts:37`、`:423`、`:436`、`:451`。 |
| **P1** | 历史回填在队列中时，正常 tail poll 读入新增的 2,084,890 B。随后测量单次完整 backfillStep | 最后一片连续三次为 **29.38 / 25.63 / 25.49 ms**，对比上限 **8 ms**。三次最终总输出均为 32,001 | 历史扫描有字节和时钟预算，最后一次重放在同一调用里从分界读到当前 committed，调用 scanner 时未传预算。这是增长压力场景。应将重放游标也纳入切片调度，验收从进入到返回的完整一片。见 `src/resolver.ts:927`、`:956`、`:958`。 |
| P2 | 一个可继续增长的 Claude step 在 2 s 输出 400 时保存，之后修订为 5 s 输出 500 | 连续读取 peak 为 **100 tok/s**，恢复后始终为 **200 tok/s**。两者最终 live、LAST_TURN 和总输出相同 | 保存的是含可变环中 step 的峰值，恢复时却当作不可撤销的历史峰值。分别存储已最终确定的 peak 和仍可修订的 step。见 `src/streamrates.ts:434`、`:439`、`:465`。 |

### 验证矩阵与代码审查范围

| 项目 | 最终实测 |
|---|---|
| `orca plugin test "$PWD"` | **123/123**，9 文件，0 失败、跳过、取消或待办，10.397 s，退出 0 |
| 原生文件分布 | scanner 14、adapters 18、rates 12、worker-lifecycle 16、panel 13、core 10、smoke 7、remediation 20、signoff 13 |
| `orca plugin check "$PWD"` | 五个正式 panel 场景全部渲染，退出 0 |
| `orca plugin validate "$PWD"` | 单一右侧面板、trusted-worker 和四项 capability，退出 0 |
| `./node_modules/.bin/tsc --noEmit` | 退出 0 |
| `node scripts/bench.mjs` | 退出 0，三个输入摘要与上轮一致 |
| 六个既有资源探针与 Codex 两组对照 | 各用独立 helper，固定/新 ID 和 1/20 Hz 都完成 256 轮，两种 switch 均完成冻结与推进时钟的两次对照 |
| 本报告附录的差分探针 | 五项数值一致性及一项完整切片预算均未达到，退出 1。独立于上述九个文件 |

实际使用 `/Applications/Orca.app/Contents/Resources/bin/orca`，工作目录是本插件根目录。通过 Orca 的 Git 检查点 **`a076bd0 → 0b6ba61`** 核验了本轮真实 diff，包含 README 和八个生产文件，共 671 行新增、238 行删除。复核前，工作目录逐文件等于后者。九个测试文件、bench 和上轮 QA 报告均与前者逐字节相同。正式测试名称也与上轮执行记录完全对应。本轮 QA 只更新本报告。生产源码与配置摘要为 `d8ec6970f16330c268b4dd2493b28498036f3049d1ed2c5de0b9eefce2aa88a0`，算法见第一轮。

- **扫描与文件索引。** 反向行首搜索已记录续跑位置并检查剩余预算。Claude 索引采用 256 项 LRU，Codex 会复查移出七天窗口的旧日目录，既有回归用例通过。回填末片的同步重放以及 IDs-only 恢复的反例见上表。
- **速率和展示。** 三级时间桶改善了推进时钟的窗口查询，按结束时刻保留的 step 与作用域内跨流轮次通过原生差分用例。子会话表与选择视图现使用实际文件归属。仍需覆盖同一输入在分界或持久化前后的等价性。
- **I/O 与策略。** transcript FD 池和文件头读取已使用 `openWithin`，核对已开 FD 的 fstat 与解析后文件名的 lstat。SQLite 路径执行的是打开前后两次文件名身份检查，Node SQLite 接口的实际 DB 描述符未在此处做 fstat。稳定符号链接、只读、内容 canary 和清单策略测试通过。并发路径替换的完整保证未在此轮动态证明。生产 diff 未见针对测试名、fixture 或基准参数返回预置结果的分支，也未新增禁用导入。见 `src/paths.ts:80`、`src/adapters/antigravity.ts:397`。

### 最终标准基准

Apple M2、Orca 1.4.298、Electron 45.6.1 / Node 24.23.0。数据为同一脚本的独立复跑。scanner 的 GB/s 按逻辑文件大小及中位耗时计算，内存使用十进制 MB。

| 指标 | 100 MB 合成混合 | 102.66 MB 真实 Claude | 18.45 MB 合成密集 | 16 流 × 96 事件 |
|---|---:|---:|---:|---:|
| 匹配行数 | 2,375 | 1,912 | 128,000 | — |
| Scanner GB/s，64 / 256 KiB | 2.6444 / 4.6060 | 2.1346 / 2.2625 | .3641 / .3665 | — |
| 首次 poll，ms / 初始 live，tok/s | 1.191 / 109.1 | 2.039 / 0 | 6.499 / 3,614 | — |
| 回填总耗时 ms / 片数 | 33.210 / 12 | 68.527 / 13 | 244.661 / 41 | — |
| 整片 p50 / max，ms | 2.476 / 3.735 | 4.913 / 5.636 | 5.502 / 7.882 | — |
| workspace 构建 p50 / p95 / max，ms | .0192 / .0285 / .0751 | .0225 / .0319 / .0952 | .0198 / .0272 / .0325 | .0550 / .0647 / .1172 |
| session 构建 p95，ms | .0332 | .0334 | .0321 | .0489 |
| select handler p95，workspace / session，ms | .0335 / .0228 | .0414 / .0333 | .0346 / .0267 | .1265 / .0942 |
| 最大 JSON，B | 611 | 667 | 614 | 1,868 |
| 未增长 poll p95 / max，µs | 8.375 / 15.334 | 3.792 / 7.292 | 4.708 / 8.083 | 2.500 / 48.750 |
| GC 后 RSS 基线 / 实测，MB | 72.5975 / 87.4414 | 72.5975 / 87.7363 | 72.6467 / 135.0533 | 72.5975 / 94.4210 |
| GC 后插件 JS 堆增量，MB | +1.1952 | +1.3130 | +1.1677 | +1.8955 |

真实文件 102,658,711 B，输出 **618,644 token**。各组的 100 次未增长 poll 均读 0 字节。16 流时实际额外打开 16 个 FD、2 个定时资源。四组最后一个 lease abort 后均为 **0 FD / 0 定时资源 / 0 lease**，shutdown 后定时资源增量仍为 0。五个 UI 场景的组件数/计入文本节点数分别为 1/1、66/90、32/46、66/90、40/54。40 次选择至原生组件树稳定的 p50/p95/max 为 **1.482/1.964/3.213 ms**。未包含显示器像素绘制或安装态等待五分钟后回收进程的实测。

### 最终文件与事件增删探针

下表为每个独立进程 GC 后的绝对 heapUsed，单位 MB。Codex 两列各自的 `stale` 在五个采样点全部为 **0**。固定组与新 ID 组每轮同样创建、删除 64 个文件。事件组每轮推进 6 s，16 个流分别按指定频率生成事件。原始驱动与命令保留在第三轮及第二轮附录。

| 轮次 | Claude 固定 ID | Claude 新 ID | Codex 固定 ID | Codex 新 ID | 每流 1 Hz | 每流 20 Hz |
|---|---:|---:|---:|---:|---:|---:|
| 0（预热） | 7.4923 | 7.4926 | 7.3921 | 7.3910 | 7.5300 | 7.8430 |
| 32 | 7.5307 | 7.5987 | 7.5752 | 7.5829 | 8.0144 | 10.4740 |
| 64 | 7.5388 | 7.6021 | 7.5980 | 7.5973 | 8.0003 | 10.9535 |
| 128 | 8.1359 | 7.6146 | 7.6230 | 7.6237 | 8.0043 | 11.2088 |
| 256 | 7.5615 | 7.6231 | 7.6603 | 7.6578 | 8.0211 | 10.9546 |
| 释放状态后再 GC | 7.5341 | 7.5356 | 7.6274 | 7.6250 | 7.5068 | 7.5084 |

在负责人明确的 **P1-15** 口径下，本轮标准场景和指定资源探针通过。Claude 新 ID 组 16,448 次文件发现/删除后的预热至终点增量为 **0.131 MB**，前一轮为 4.824 MB。Codex 两组终点堆相差不足 0.003 MB。事件 20 Hz 组相对预热的终点增量 **3.112 MB**，最高采样增量 **3.366 MB**。本轮在指定负载中未观察到随不同文件或事件数持续增加的保留。总 RSS 按规格负责人的要求单列为观测值。

### 缓存切换与推进时钟探针

每组 16 流，每轮预热 100 次，再测 300 次完整的 workspace snapshot。冻结和每次前进 1 ms 两种模式交替执行两遍。单位均为 ms。

| 每流事件数 | 时钟 | 第一遍 p50 / p95 / max | 第二遍 p50 / p95 / max |
|---:|---|---:|---:|
| 96 | 冻结 | .0547 / .0721 / .1509 | .0543 / .0660 / .2922 |
| 96 | 推进 | .0702 / .0915 / .1256 | .0648 / .0791 / .1210 |
| 2,000 | 冻结 | .0565 / .0720 / .2061 | .0558 / .0686 / .1255 |
| 2,000 | 推进 | .0745 / .0946 / .2230 | .0694 / .0806 / .2102 |

2,000 个不同完成时刻的推进时钟 p95 已从上轮的 0.584/0.612 ms 降为 **0.0946/0.0806 ms**。各组 p95 均在 0.2 ms 内。少数单次构建超过 0.2 ms，实测最大值如表。

<details>
<summary>复现六项补充验收的完整脚本</summary>

从插件根目录执行。将下方代码保存到 `/tmp/token-qa4-differential.mjs`，运行命令。脚本只读生产模块，使用可删除的临时夹具，输出每个对照值和未通过检查名称。理想退出码为 0，本轮为 1。

```sh
ELECTRON_RUN_AS_NODE=1 "/Applications/Orca.app/Contents/Frameworks/Orca Helper (Plugin).app/Contents/MacOS/Orca Helper (Plugin)" --experimental-transform-types --expose-gc /tmp/token-qa4-differential.mjs
```

```js
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
const load = name => import(pathToFileURL(path.resolve('src', name+'.ts')))
const { Engine } = await load('engine')
const { defaultRoots } = await load('resolver')
const base = Date.UTC(2026,11,8,12)
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'tm-qa4-'))
const roots = defaultRoots({HOME:dir, ORCA_USER_DATA_PATH:dir})
const all = []
const failures = []
function check(name,actual,expected) {
  try { assert.deepEqual(actual,expected) } catch { failures.push(name) }
}
function engine() {
  const e=new Engine({call:async()=>({})},roots,()=>base)
  all.push(e); return e
}
const row = o => JSON.stringify(o)+'\n'
const at = t => new Date(t).toISOString()
const request = t => row({type:'api-request', timestamp:at(t)})
const msg = (id,out,t) => row({type:'assistant',timestamp:at(t),message:{id,usage:{input_tokens:1,output_tokens:out}}})
const usage = (id,out,t,dur=1000) => request(t-dur)+msg(id,out,t)
const other = n => row({tool:'x'.repeat(n)})
function track(e,name) {
  const p=path.join(dir,name)
  e.workspace('w').files.add(p)
  return e.store.track(p,'claude',name,null)
}
function read(e,p) {e.store.poll(track(e,p),base)}
function finish(e) {
 const times=[]
 while(e.store.backfilling) {
   assert.ok(times.length<500)
   const t=performance.now(); e.store.backfillStep(base); times.push(performance.now()-t)
 }
 return times
}
const stats = e => {const s=e.snapshot('w','all',1);return {out:s.b[3],live:s.live,last:s.tps,peak:s.peak}}
function resume(a,names) {
 const cps=JSON.parse(JSON.stringify(a.store.checkpointList()))
 const b=engine()
 for (const cp of cps)b.store.checkpoints.set(cp.path,cp)
 for (const name of names)read(b,name)
 return b
}
const save = (name,data) => fs.writeFileSync(path.join(dir,name),data)
const add = (name,data) => fs.appendFileSync(path.join(dir,name),data)
try {
 const a=engine(), names=['parent','child'], min=60_000
 save('parent',usage('p1',400,base-10*min)+usage('p2',40,base))
 save('child',usage('c1',40,base-6*min)+usage('c2',40,base-3*min))
 for(const n of names)read(a,n)
 assert.equal(stats(a).last,130)
 const b=resume(a,names)
 console.log(JSON.stringify({probe:'bridged restart',before:stats(a),after:stats(b)}))

 check('bridged restart',stats(b),stats(a))

 const x=engine();save('amend',request(base-6000)+msg('m',400,base-4000));read(x,'amend')
 const y=resume(x,['amend'])
 add('amend',msg('m',500,base-1000));read(x,'amend');read(y,'amend')
 assert.equal(stats(x).peak,100)
 console.log(JSON.stringify({probe:'amended peak',continuous:stats(x),restored:stats(y)}))

 check('amended peak',stats(y),stats(x))

 const z=engine(), rows=[]
 for(let i=0;i<1400;i++)rows.push(usage('id'+i,i<376?40:10,base-(1399-i)*5,5))
 save('dense-resume',rows.join(''));read(z,'dense-resume');finish(z)
 const full=stats(z),zz=resume(z,['dense-resume']),cp=z.store.checkpointList()[0]
 console.log(JSON.stringify({probe:'active window',before:full,after:stats(zz),savedBuckets:cp.window.length,checkpointBytes:Buffer.byteLength(JSON.stringify(cp))}))

 check('active window',stats(zz),full)

 const k=engine(),l=engine(), oldname='ids-only'
 save(oldname,usage('repeated',80,base-4500));read(k,oldname)
 add(oldname,other(720*1024)+msg('repeated',20,base-3000));read(k,oldname)
 const legacy=JSON.parse(JSON.stringify(k.store.checkpointList()[0]))
 assert.deepEqual([legacy.buckets[3],legacy.lastMsgIds],[80,['repeated']])
 delete legacy.lastMsgs
 l.store.checkpoints.set(legacy.path,legacy)
 add(oldname,msg('repeated',90,base-2000));read(k,oldname);read(l,oldname)
 assert.equal(stats(k).out,90)
 console.log(JSON.stringify({probe:'IDs-only near/far maximum',continuous:stats(k),restored:stats(l)}))

 check('legacy counted maximum',stats(l).out,stats(k).out)

 const first=request(base-6000)+msg('same',200,base-4000), second=msg('same',400,base-2000)
 const s=engine(),t=engine()
 save('tiny',first+second);read(s,'tiny');save('split',first+other(720*1024)+second);read(t,'split')
 assert.ok(t.store.backfilling);finish(t)
 console.log(JSON.stringify({probe:'Claude delta across cut',sequential:stats(s),reconciled:stats(t)}))

 check('Claude delta across cut',stats(t),stats(s))

 const lastSlices=[]
 for(let repeat=0;repeat<3;repeat++){
  const e=engine(), name='queued'+repeat
  save(name,other(10*1024*1024)+usage('old',1,base-20_000));read(e,name)
  assert.ok(e.store.backfilling)
  const appended=Array.from({length:16_000},(_,i)=>msg('r'+i,2,base-3000+i%3000)).join('')
  add(name,appended);read(e,name)
  const times=finish(e)
  lastSlices.push(times.at(-1))
  assert.equal(stats(e).out,32001)
  console.log(JSON.stringify({probe:'growing tail',appendBytes:Buffer.byteLength(appended),sliceMs:times}))
 }
 check('replay slice budget',lastSlices.every(ms=>ms<=8),true)
 console.log(JSON.stringify({failed:failures}))
 if(failures.length) process.exitCode=1
} finally {for(const e of all)e.store.pause();fs.rmSync(dir,{recursive:true,force:true})}
```

</details>

---

## 第三轮历史记录 · 2026-12-08

**CHANGES REQUIRED，暂不发布。** 前两轮的 110 项原生用例全部通过，包括上轮失败的 18 项。新增 13 项后，最终结果为 **123 项，110 项通过，13 项失败**。同一 Claude 消息跨重启续写时速率少计，Codex 的重复累计记录跨回填边界时速率翻倍。Host 历史滞后时，子会话表格仍显示 90 token，打开详情已经是 120。新用例还检出了不同时间戳的窗口丢失、跨流轮次合并和旧检查点升级问题。

**P1-15 采用本轮规格负责人明确的口径。** 四个标准场景的存活 JS 堆增量均 ≤4.0 MB，Codex 同目录 256 轮文件增删后残留 0，lease 关闭后的 FD/计时器为 0。另测同等数量的 Claude 文件后，生产索引的存活堆增长 **4.824 MB**，释放索引后回收 **4.781 MB**。因此仍有可修复的插件堆保留。下表单列实际 OS RSS。总 RSS 在本轮口径中仅作观测指标。

### 最终验证矩阵

| 命令或套件 | 结果 |
|---|---|
| `orca plugin test "$PWD"`，新增第三轮用例前 | 8 文件，110/110，0 跳过，10.181 s，退出 0 |
| 同一命令，最终工作目录 | 9 文件，110/123，13 失败，0 跳过、取消、待办，10.195 s，退出 1 |
| `src/signoff.test.ts` 独立复跑 | 使用同一 Orca 注册器，13 项业务断言再次失败。6 个旧具名套件和原有独立用例在完整运行中均通过 |
| `orca plugin check "$PWD"` | 退出 0，empty、live、idle、backfilling、remote 均成功渲染 |
| `orca plugin validate "$PWD"` | 退出 0，单一右侧面板、四项能力、trusted-worker 清单通过 |
| `./node_modules/.bin/tsc --noEmit` | 退出 0 |
| `node scripts/bench.mjs` | 退出 0，与前两轮相同的三份输入摘要。真实文件输出仍为 618,644 token |

原有测试分布为 scanner 14、adapters 18、rates 12、worker-lifecycle 16、panel 13、core 10、smoke 7、remediation 20，全部通过。正式命令使用 `/Applications/Orca.app/Contents/Resources/bin/orca` 和当前插件绝对路径。第三轮 QA 只新增 [signoff.test.ts](../src/signoff.test.ts) 并更新本报告。上轮结果与本轮基线中的 110 个用例和 6 个具名套件名称全部对应。基准脚本与上轮记录的 SHA-256 相同。工作树缺少独立的已提交生产基线。本轮生产路径审查未见测试环境特判、预置测试答案或规避断言。以下固定上限在常规运行中同样生效。受审非测试源码及配置 SHA-256 为 `d193367dd6282feef1f62e69d0bf3c51ddc5a2b0cf021d7554e16aee14f82b55`，算法见第一轮。

### 发布阻塞与回归证据

表内行号对应 [signoff.test.ts](../src/signoff.test.ts)。顺序读取、不中断 tail、前一版持久化格式及原有 `rates.ts` 公式分别作为独立参照。没有发现 P0。测试在临时目录中运行，安全边界的竞态结论限于源码检查。

| 优先级 | 测试行 | 现场结果与根因 | 修复验收 |
|---|---:|---|---|
| P1 | 53 | 同文件、同时钟、无新增数据，重启前 200 tok/s，恢复后 100。96 个不同完成时刻都在 10 秒内。检查点只保存最新 64 桶。`src/streamrates.ts:226`、`:246` | 保留活跃窗口所需的全部贡献。复测不均匀输出和移动窗口的边缘。 |
| P1 | 65 | Claude 同一消息从 20 增至 50 out。连续读取与重启读取均计 50，但 LAST_TURN 分别为 25 与 20，live 分别为 16.7 与 6.7。恢复的 ID 使用量没有链接到对应的可修正时间事件。`src/adapters/claude.ts:90`、`:160`、`src/streamrates.ts:243` | 对最近可增长的 ID 恢复时间贡献，使重复内容块的桶、时长与 turn 同步。 |
| P1 | 99 | 正常块被后续块延伸至 now + 3 s。总量 350、live 0 正确，LAST_TURN 仍为 58.3。amend 先改 turn，再判断新事件是否有效。`src/streamrates.ts:98`、`:111`、`:116` | 先校验更新后的完整事件，按同一规则撤销旧贡献并更新各项摘要。 |
| P1 | 105 | 9,000 个不同毫秒在同一 10 秒窗，早段输出较高。原公式 4,000 tok/s，桶实现得到 2,000。超过上限时直接删除尚有效的旧桶。`src/streamrates.ts:132` | 限制明细内存时仍须保留有效窗口的和与分母。 |
| P1 | 114 | 子流在父流暂停的间隔内持续工作，四个 step 形成同一工作区轮次。原公式 130，生产计算 40 tok/s。每流先丢弃各自上一轮，再合并剩余 turn，导致桥接前的父流贡献消失。`src/streamrates.ts:53`、`:270` | 按作用域内全部事件的五分钟间隔确定轮次，再汇总流贡献。 |
| P1 | 193、211 | 同一 Codex 记录出现在 attach 分界两侧，顺序读与分片读的总输出均为 100，live 却从 60 变为 120。17 个 Claude ID 在两侧重放，顺序读 170，分片读 180。Codex 只修正桶总量。Claude 分界表只纳入前 16 个 ID。`src/adapters/codex.ts:182`、`:232`、`src/adapters/claude.ts:36`、`:145`、`:199` | 同一分界应同时生成一致的规范桶和速率贡献。用顺序读取作为跨分界基准。 |
| P1 | 139 | 3 MiB 合法未闭合记录在后续追加时才出现结构针。每次 positioned read 将受控时钟推进 1 ms，预算 5 ms 的一次调用连续读 49 次。向前寻找换行已有 deadline，向后寻找行首仍无 deadline。`src/scanner.ts:182`、`:297` | 让反向查找和长行复制共享可续跑的时间与字节预算。49 是模型中的读取次数，实际基准时间见下表。 |
| P2 | 75、91 | 升级前的 `checkpoints.v1` 三元 turn 使 120 tok/s 的已完成会话显示 IDLE，峰值仍为 120。另一份只有 ID 的合法检查点，隔 9 MiB 工具输出后应为 35 out，实际为 65。恢复端只读四元 turn。扩为 8 MiB 的回看仍会静默遗漏已记 ID。`src/streamrates.ts:252`、`src/resolver.ts:739`、`:760` | 识别前一版 turn 格式。对未恢复的 ID 启动分段重建。 |
| P2 | 127 | 冷开先读新 tail，后读旧历史。空闲 sparkline 24 格全部满格。按结束时刻的基准应是渐升形状。32 格环按到达顺序覆盖了最新完成的 step。`src/streamrates.ts:92`、`:329` | 按完成时刻保留最新明细，检查 tail/历史逆序抵达后的 24 格。 |
| P2 | 163 | 索引记录的日目录进入七天窗口以外后，删除其中一个文件但保留目录。再次调用 find 和 subagents 仍返回旧文件。refresh 只复查窗口内或整个路径已消失的目录。`src/resolver.ts:501`、`:514` | 陈旧目录 mtime 或命中路径失效时，同步清理三个索引。 |
| P2 | 180 | Host 子会话报告 90，文件已记 120。选中后的汇总正确为 120，选择表仍显示 90。表行仅从按父 ID 组织的 map 取本地文件，随即回退到旧 Host 值。`src/engine.ts:372`、`:480` | 表行和选择视图复用相同的子流归属和取数规则。 |

另有三条发布约束需要单独处理：

- **P1 · 堆。** ClaudeIndex 的 byId 在命中新文件后长期保留 ID 和路径，目录清空后仍然可达。固定 ID 对照和释放索引的测量见下节。按有效目录或有限生命周期淘汰记录，并在相同文件轮换负载上验收。`src/resolver.ts:334`、`:340`。
- **P1 · 缓存切换时延。** 官方四组的 workspace 构建 p95 全部低于 0.2 ms。新实现以精确的 `now` 作 memo key。时钟前进时仍遍历每一个活动桶。16 个活跃流各有 2,000 个不同完成时刻时，两次独立采样块 p95 为 **0.584/0.612 ms**。需要在时钟前进的条件下验收同一快照预算。`src/streamrates.ts:147`、`:161`、`:184`、`scripts/bench.mjs:226`。
- **P1 · 物理路径边界。** 顶层可信根、拒绝异常解析、合法 `..archive`、根内外静态别名和 AGY 数据库准入均已核对。FD 池/读取文件头先验证路径、随后按原路径打开，未绑定已核验的文件对象身份。目录和 DB 也独立按名称操作。对可能变化的目录，README 的绝对物理约束尚缺保证。应将授权与实际打开对象绑定，再核验对象身份。本轮没有观测到越权读取。`src/paths.ts:51`、`src/resolver.ts:87`、`:91`、`:295`、`:298`、`src/adapters/antigravity.ts:365`、`:396`。

### 前两轮修复的复核范围

| 前次编号 | 第三轮判定与边界 |
|---|---|
| P1-01、02、03 | 9 MiB 未闭合 EOF 保持待提交、短头摘要增长及两种轮换、300 个重复 Antigravity 步跨界，全部通过。step ranges 已替换原 256 项边界表。 |
| P1-04、05、06 | Codex reset 与安静尾段检查点基线、按工作区 ID 隔离 Claude 去重、26 个子文件全部记账，原反例通过。Codex 重复事件的速率及同文件 Claude 回放另见测试 193/211。 |
| P1-07、08、09、10 | 上轮精确用例通过。子行和详情一致性、不同时间桶的高密度窗口、修订后的非法事件、跨流连续轮次仍有上述反例。 |
| P1-11、12、13 | 双面板滚动 20/10 s 和最新值、接受范围内的序列化字节上限、选中 scope 匹配均通过。worker 对身份字段按 JSON 字节数准入。超额身份会被拒绝或回退为 all，原 payload 用例检验的是实际发送大小。 |
| P1-14、15、16、17 | 前向定时查找、合法 3 MiB 行的既有字节预算用例、标准 Codex churn、稳定路径约束和两事件重启均通过。反向查找、Claude churn、打开对象身份、忙窗口和旧存储恢复仍需处理。 |
| P2-01、07 | IDs-only 的 700 KiB 间隔、近期日目录删除、同路径换 inode 均已修复。9 MiB 间隔与移出近期窗口的目录仍会保留错误状态。 |
| P2-02、03、04、05、06 | 安全整数步号、检查点依序持久化及失败后 dirty、shutdown timeout 释放、degraded 和可得的 Claude/Codex producer 采集、面板运行时 schema 均已核对。 |
| 第二轮跨适配器检查点及快照性能 | 三种解析器的安静尾段恢复用例均通过。独立的最新块续写、不同时间戳的恢复及变时钟切换仍未达标。 |

### 第三轮标准基准

Apple M2，macOS arm64，Orca 1.4.298，Electron 45.6.1 / Node 24.23.0。每种输入在独立 helper 中运行，沿用原 bench 的预热、分位数和十进制 MB 定义。三个文件与前两轮 SHA-256 完全相同。

| 指标 | 100 MB 合成混合 | 102.66 MB 真实 Claude | 18.45 MB 合成密集 | 16 流 × 96 事件 |
|---|---:|---:|---:|---:|
| 匹配行数 | 2,375 | 1,912 | 128,000 | — |
| Scanner GB/s，64 / 256 KiB | 2.6505 / 4.5766 | 2.0849 / 2.2307 | .3596 / .3658 | — |
| 首次 poll，ms / 初始 live，tok/s | 1.012 / 109.1 | 1.792 / 0 | 6.119 / 3,614 | — |
| 回填总 ms / 片数 | 30.351 / 12 | 65.465 / 13 | 249.502 / 43 | — |
| 回填片 p50 / max，ms | 2.315 / 3.146 | 4.892 / 5.587 | 5.502 / 5.883 | — |
| workspace 构建 p50 / p95 / max，ms | .0186 / .0208 / .0802 | .0230 / .0338 / .0637 | .0205 / .0273 / .0345 | .0560 / .0715 / .1337 |
| session 构建 p95，ms | .0324 | .0305 | .0296 | .0528 |
| 缓存 select handler p95，workspace / session，ms | .0334 / .0283 | .0416 / .0327 | .0370 / .0320 | .1272 / .0743 |
| 最大 JSON，B | 611 | 667 | 614 | 1,868 |
| 未增长 poll p95 / max，µs | 3.958 / 8.541 | 4.042 / 8.708 | 4.583 / 10.667 | 1.291 / 3.959 |
| GC 后 RSS 基线 / 实测，MB | 72.5320 / 87.2940 | 72.5484 / 88.5064 | 72.5975 / 129.2206 | 72.5484 / 93.1758 |
| RSS / 存活 JS 堆增量，MB | +14.7620 / +1.0950 | +15.9580 / +1.1826 | +56.6231 / +1.1045 | +20.6275 / +1.5416 |

四组未增长文件的 100 次 poll 均读 0 字节。16 流打开时，实际 FD 增量 16、Node 定时资源增量 2。全部四组在 lease abort 后均为 0 FD、0 计时资源、0 lease，shutdown 返回后也为 0 个新增计时器。五个原生树的组件数/含文本节点数依次为 1/1、66/90、32/46、66/90、40/54。40 次面板选择到组件树稳定的 p50/p95/max 为 **1.464/2.356/3.347 ms**。没有在安装态等待宿主五分钟回收或测量屏幕像素首帧。

### 文件和事件 churn 的内存验收

按第二轮报告中的同一份 codex-churn 程序、同一个 helper、每轮 64 个创建后又删除的 rollout、每次采样两次完整 GC 重跑。对比两个独立进程的保留量，绝对堆含测试驱动与 TS 加载成本。

| 轮次 | Codex 固定 ID 残留路径 / heap MB | Codex 新 ID 残留路径 / heap MB | Claude 固定 ID heap MB | Claude 新 ID heap MB |
|---|---:|---:|---:|---:|
| 0（预热） | 0 / 7.3067 | 0 / 7.3058 | 7.4182 | 7.4182 |
| 32 | 0 / 7.4996 | 0 / 7.4989 | 7.4544 | 8.0554 |
| 64 | 0 / 7.5123 | 0 / 7.5116 | 7.4624 | 8.6521 |
| 128 | 0 / 7.5371 | 0 / 7.5305 | 7.4735 | 10.5066 |
| 256 | 0 / 7.5693 | 0 / 7.5686 | 7.4850 | 12.2420 |
| 释放索引后再 GC | — / 7.5364 | — / 7.5358 | 7.4593 | 7.4607 |

**Codex 同目录对照通过。** 两组各自较预热增长约 0.263 MB，终点相差不到 0.001 MB。第二轮相同实验的 16,448 条失效路径已清零。**Claude 对照失败。** 同样 16,448 次文件发现和删除，固定组增长 0.067 MB，使用不同 ID 的组增长 4.824 MB。释放索引对象后两组收敛到约 7.46 MB。

**事件 churn。** 16 个独立生产 StreamRates，每轮推进 6 s，连续 256 轮。每流 1 step/s 时，第 0/32/64/128/256 轮的 GC 后堆为 7.410/7.702/7.826/7.751/7.727 MB。每流 20 step/s 压力条件下依次为 7.594/12.187/12.849/13.446/11.902 MB，释放状态后为 7.417 MB。高密度组观察到的是随保留窗口、批量淘汰波动的活跃堆，不能据此断言随时间无限增长。该组相对预热轮的峰值增量为 **5.852 MB**。Claude 文件实验另有随不同文件数增长的独立证据。

**缓存时钟对照。** 使用真实 Engine、16 份实际文件、相同的数据与存活状态。每组预热 100 次、记 300 次 p95，两次交替重复。每流 96 个不同时间桶时，冻结时钟为 0.079/0.071 ms，时钟每次增加 1 ms 为 0.141/0.122 ms。每流 2,000 桶时，冻结为 0.071/0.068 ms，推进时钟为 **0.584/0.612 ms**。两者均已缓存 workspace、文件和计数，每次快照的总桶均由断言校验。后者是独立压力情景，不能据此换算典型会话的时延。

<details>
<summary>补充实验的复现脚本与命令</summary>

Codex 使用第二轮“索引存活堆对照”的原脚本和 fixed / unique 两个参数。以下为 Claude、事件压力和时钟对照的完整测量驱动。从插件根目录执行，将代码保存为 `/tmp/token-qa3-resources.mjs`，每种配置都启动一个新的 helper。

```sh
probe() {
  ELECTRON_RUN_AS_NODE=1 "/Applications/Orca.app/Contents/Frameworks/Orca Helper (Plugin).app/Contents/MacOS/Orca Helper (Plugin)" --expose-gc --experimental-transform-types /tmp/token-qa3-resources.mjs "$@"
}
probe claude-fixed
probe claude-unique
probe events 1
probe events 20
probe switch 96
probe switch 2000
```

```js
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
const load = name => import(pathToFileURL(path.resolve('src',name + '.ts')))
const { StreamRates } = await load('streamrates')
const { ClaudeIndex, defaultRoots } = await load('resolver')
const { claudeSlug } = await load('adapters/claude')
const { Engine } = await load('engine')
const mode = process.argv[2]
const base = Date.UTC(2026,11,8,12)
const root = fs.mkdtempSync(path.join(os.tmpdir(),'tm-signoff-'))
const roots = defaultRoots({ HOME:root, ORCA_USER_DATA_PATH:root })
async function sample() {
  global.gc(); await new Promise(r=>setImmediate(r)); global.gc()
  return process.memoryUsage().heapUsed / 1e6
}
const marks = [0,32,64,128,256]
try {
 if (mode.startsWith('events')) {
  const hz = Number(process.argv[3])
  let states = Array.from({length:16},()=>new StreamRates())
  for(let n=0;n<=256;n++) {
    for(let j=0;j<6*hz;j++) {
      const end = base+6000*n+j*1000/hz
      for(const s of states)s.add({tStartMs:end-1000/hz,tEndMs:end,out:2,coarse:false},end,0)
    }
    if(marks.includes(n)) console.log(JSON.stringify({mode,hz,n,heap:await sample()}))
  }
  states=null
  console.log(JSON.stringify({mode,hz,dropped:true,heap:await sample()}))
 } else if (mode.startsWith('claude')) {
  let index = new ClaudeIndex(roots)
  const w=path.join(root,'work'),dir=path.join(roots.claudeProjects,claudeSlug(w))
  fs.mkdirSync(dir,{recursive:true})
  for(let n=0;n<=256;n++) {
   for(let j=0;j<64;j++) {
     const id='aaaaaaaa-0000-0000-0000-'+(1+j+(mode==='claude-unique'?n*64:0)).toString(16).padStart(12,'0')
     const file=path.join(dir,id+'.jsonl')
     fs.writeFileSync(file,'{}\n')
     assert.equal(index.find(id,w,base+n*11000),file)
     fs.unlinkSync(file)
   }
   if(marks.includes(n)) console.log(JSON.stringify({mode,n,heap:await sample()}))
  }
  index=null
  console.log(JSON.stringify({mode,dropped:true,heap:await sample()}))
 } else {
  const per=Number(process.argv[3])
  let now=base
  const e=new Engine({call:async()=>({})},roots,()=>now)
  const w=e.workspace('w')
  try {
    for(let i=0;i<16;i++){
      const p=path.join(root,'s'+i+'.jsonl'),sid='s'+i
      const rows=Array.from({length:per},(_,j)=>JSON.stringify({type:'assistant',timestamp:new Date(base-(per-1-j)*(per===96?500:50)).toISOString(),message:{id:i+'/'+j,model:'qa',usage:{input_tokens:5,output_tokens:250}}}))
      fs.writeFileSync(p,rows.join('\n')+'\n');w.files.add(p)
      w.sessions.push({sessionId:sid,agent:'claude',title:'Bench',updatedAt:base,totalTokens:0,running:true})
      w.agents.push({sessionId:sid,agent:'claude',state:'working',title:'',stateStartedAt:base-5000})
      e.store.poll(e.store.track(p,'claude',sid,null),base)
      while(e.store.backfilling)e.store.backfillStep(base)
    }
    const wanted=16*per*250
    for(const advancing of [false,true,false,true]){
     const ms=[]
     for(let j=0;j<400;j++){
      if(advancing)now++
      const t=performance.now(),s=e.snapshot('w','all',j),cost=performance.now()-t
      assert.equal(s.b[3],wanted)
      if(j>=100)ms.push(cost)
     }
     ms.sort((a,b)=>a-b)
     console.log(JSON.stringify({mode,per,advancing,p50:ms[149],p95:ms[284],max:ms[299]}))
    }
  } finally {e.store.pause()}
 }
} finally {fs.rmSync(root,{recursive:true,force:true})}
```

</details>

---

## 第二轮历史记录 · 2026-12-08

**CHANGES REQUIRED。** 原有 90 项原生测试全部通过。加入 20 项边界测试后，完整套件 **110 项，92 项通过，18 项失败**。上一轮 24 项中，**8 项关闭，15 项部分修复，1 项仍开放**。本轮没有发现 P0。应阻止发布的实测问题包括重启重复计数、工作区计数串扰、事件速率错误、消息超过 4 KiB，以及已删除 Codex 文件在 JS 堆中持续存活。

密集日志的最慢回填片从 **691.66 ms 降至 5.59 ms**，真实 Claude 文件的历史输出仍为 **618,644 token**。在 16 流场景中，最后一个面板断开后，真实 FD 和计时器增量都回到零。发布仍需满足长记录的分片预算、缓存快照构建时延和 80 MB 总 RSS 等原规格门槛。验收依据见[产品规格](PRODUCT_SPEC.md)与[实现审查](CLAUDE_REVIEW.md)。

### 执行与审查范围

| 命令 | 本轮结果 |
|---|---|
| `orca plugin test "$PWD"`，加入二轮用例前 | 7 个文件，90/90，0 跳过，9.839 s，退出 0 |
| 同一命令，最终工作目录 | 8 个文件，92/110，18 失败，0 跳过、取消或待办，10.125 s，退出 1 |
| `orca plugin check "$PWD"` | 退出 0，empty、live、idle、backfilling、remote 五个原生场景渲染成功 |
| `orca plugin validate "$PWD"` | 退出 0；trusted-worker、单面板和四项能力通过 manifest 校验 |
| `./node_modules/.bin/tsc --noEmit` | 退出 0 |
| `node scripts/bench.mjs` | 退出 0；真实文件身份与三个样本的摘要均已核对，结果见下表 |

测试与校验使用 `/Applications/Orca.app/Contents/Resources/bin/orca`，工作目录为本报告所在插件的根目录。原有七个文件的通过数为 scanner 14、adapters 18、rates 12、worker-lifecycle 16、panel 13、core 10、smoke 7。新增 [remediation.test.ts](../src/remediation.test.ts) 的 20 项中，稳定符号链接的准入/拒绝和双面板滚动发送边界两项通过。其余 18 项都执行到了业务断言。

逐一读取了 paths、scanner、rates、resolver、engine、worker、panel、三个适配器、适配器公共类型及 README。核对了原生套件注册、快照协议和 benchmark 调用的生产入口。上一轮记录中的 90 个用例及 5 个具名套件与本轮原始基线的名称集合完全一致。生产实现中未发现测试运行器判别、命中 fixture 后返回预置结果、跳过失败断言等测试特判。源码工作树缺少上一轮逐文件 Git 快照，不能由名称推断原测试文件逐字节相同。本轮 QA 写入仅为新增测试和本报告。当前非测试源码与配置 SHA-256 为 `741d1b6abc59adf25612a0ae9abbbf16693e4289a51045573a893fc4ed6ef253`（与第一轮相同的摘要算法）；本轮使用的 bench 脚本为 `0786e06ee78686c25455ed7ac77b5dd9fa89204f2805a127c1524985f5e04bf4`。

### 24 项修复的独立判定

“关闭”指该编号的行为契约通过复验。“部分”指原示例通过，但仍有同一契约的反例或明确缺口。测试行号均指二轮新增测试，第一轮每个失败用例的全名与位置保留在报告末尾。

| 编号 | 状态 | 本轮证据、根因与所需修正 |
|---|---|---|
| P1-01 · 未完成的 EOF 行 | 部分 | 600 KiB 示例通过。9 MiB 未闭合行使游标和检查点都提交至 9,437,346，应为 126；换行后 oversized 计数为 0，应为 1。反向查找超限后直接采用文件大小。应保留待确认位置，跨片定位上一换行，再提交。测试 79；`src/resolver.ts:237`、`:717`。 |
| P1-02 · 初次短文件摘要 | 关闭 | 身份检查比较原来的短前缀，并在文件长大后补全摘要。同 inode、同长度改写、截断和换 inode 的原生测试通过。见 `src/resolver.ts:836`、`src/scanner.ts:311`。 |
| P1-03 · Antigravity 回填重叠 | 部分 | 旧用例通过。300 个相同步号在两侧完整重放，正确输出 3,600，实测 4,128，多了 44 步。尾段只记最早 256 个步号，合并直接相加。仅有历史步的检查点恢复也会重复，见下节。以单次顺序读取为参照，保存能处理整个重叠区的状态。测试 98、306；`src/adapters/antigravity.ts:42`、`:117`、`:178`。 |
| P1-04 · Codex reset 与基线 | 部分 | 80、7、5 的重置流现在得到 92；差分基线和已记桶已分开。历史有计数、尾段全为工具输出时，恢复后的下一次增量仍从空基线计算，输出 27，应为 15。保存合并后对应的最近原始累计值。测试 98；`src/adapters/codex.ts:174`、`:197`、`src/resolver.ts:920`。 |
| P1-05 · Claude 跨工作区去重 | 部分 | guard 已缩为 512 项，并在最后一个文件移除时释放。两个物理工作区 a-b 与 a_b 共享 Claude slug，经真实 discover/poll 路径得 [50,0]，应为 [50,50]。用已解析的工作区身份划定作用域；目录 slug 有碰撞。测试 170；`src/resolver.ts:601`、`src/adapters/types.ts:67`、`src/adapters/claude.ts:242`。 |
| P1-06 · 子流过早裁剪 | 关闭 | 文件发现遍历所有 Claude/Codex 子流；26 个子流均计入父级，展示仅保留四个子行。见 `src/engine.ts:235`、`:240`、`:459`。 |
| P1-07 · Host 与本地子流归属 | 部分 | 工作区 gross 已只计一次。但 Host 列出的子会话行显示 120，选择该行时 gross/out 变为 [0,0]。子文件只按父 ID 索引，自身又被排除于 host 回退。应同时支持按自身和归属父级取文件，并按路径去重。测试 196；`src/engine.ts:372`、`:387`、`:416`。 |
| P1-08 · 活动窗口 | 部分 | 原 120 次完成通过；5,000 次同秒完成保留总数 10,000，live 却为 8,384，应为 10,000。另一个快钟事件使 512 个正常事件的 live 从应有的 1,024 降为 192。硬上限和未经时间校验的最大结束时刻共同决定淘汰。按有效事件时间聚合窗口，明细上限独立处理。测试 155、320；`src/resolver.ts:627`、`:646`。 |
| P1-09 · Claude 显式异常时长 | 关闭 | 负时长与 600,001 ms 仍入总量，显式区间传给 rates 执行过滤；缺少 request 保留 coarse 回退。见 `src/adapters/claude.ts:173`、`src/rates.ts:25`。 |
| P1-10 · 冻结最近一轮 | 部分 | working → waiting/done 的模式切换和短并行轮次通过。连续 600 个一秒 step 的总输出正确为 30,600，空闲 LAST_TURN 却显示 2，应为 51 tok/s。turn 分子分母只按尚存明细重算。应在独立的 turn 累计量中保留已经淘汰的贡献。测试 351；`src/rates.ts:74`、`:198`、`src/resolver.ts:646`。 |
| P1-11 · 滚动 20/10 s 和 latest-wins | 关闭 | 旧 burst、撤销待发旧值均通过。新增双面板共享 20 个额度；9,999 ms 截止未多发，10,000 ms 各发当时的最新值 18，逐个发送时点核对半开滚动窗口。测试 279；`src/worker.ts:321` 至 `:365`。 |
| P1-12 · 4,096 B 硬上限 | 部分 | 长 Unicode 模型名、行标题和常见 ID 已通过。一个被 worker 接受的工作区路径经 JSON 转义后，实际 post 为 **4,644 B**。准入按未转义 UTF-8 大小，最终裁剪保留 ws/sel 后直接返回。应在准入或发送边界为完整编码后的身份字段留足空间，保持身份可匹配。测试 333；`src/worker.ts:52`、`src/engine.ts:546`。 |
| P1-13 · 筛选缓存串用 | 关闭 | 读缓存和接收回复同时匹配 workspace 与 session；切换中显示 loading，过期回复被过滤。见 `src/panel.tsx:82`、`:397`。 |
| P1-14 · 每片字节与时间预算 | 部分 | 密集场景最慢 5.589 ms。合法 3 MiB 命中跨块时一次调用读 **11,468,838 B**，超过 8 MiB 加一块容差；每次 positioned read 令确定性时钟走 1 ms 的测试中，5 ms deadline 后共做 **125 次读取**才让出。后者是受控时间模型。行内找换行只顾字节上限，向前回查与复制整行也缺少统一预算。让定位和拷贝均可续跑，并计入同一 deadline/字节账本。测试 62、263；`src/scanner.ts:177`、`:200`、`:225`、`:250`、`:272`。 |
| P1-15 · 堆与总 RSS | 开放 | 四个标准场景的堆增量为 +1.01～1.31 MB，总 RSS 88.36～132.42 MB。独立文件增删实验在实际目录清空后仍保留 16,448 项，堆增长 +5.55 MB。重建索引可回收其中 5.34 MB。修正 Codex 目录索引淘汰，再分别验收两条预算。本节下方给出 JIT 对照及各组数据。见 `src/resolver.ts:387`、`:420`、`:472`。 |
| P1-16 · 物理路径约束 | 部分 | 临时空文件的稳定向外符号链接被拒绝，根内别名被接受；合法的 `..archive` 子目录却被拒绝（新增 P2 兼容性影响）。静态发现：异常均回退拼接父路径；Orca 根之下的 Codex/AGY 子树也会作为独立信任根；准入与按原路径 open 为两个操作。应只信任规定的顶层物理根，在文件、目录枚举和 DB 一致执行检查，区分 ENOENT 与其他错误，并校验打开对象身份。测试 40、55；`src/paths.ts:12`、`:40`、`src/resolver.ts:47`、`:74`、`:257`、`src/adapters/antigravity.ts:253`、`:312`。本轮没有观测到越权读取。 |
| P1-17 · 重启恢复 turn/peak | 部分 | 重新打开时保住 gross 902、peak 400、LAST_TURN 225。没有新增数据的相同窗口，live 却由 25 变为 150。恢复逻辑将整轮摘要伪装成一次近期完成。应分开存储 last-turn/peak 和最近窗口的时间桶。测试 137；`src/resolver.ts:748`、`:761`、`:940`。 |
| P2-01 · 仅含 lastMsgIds 的旧检查点 | 部分 | 紧邻 offset 的用例通过。隔一个 700 KiB 工具结果后，重复块从 30 增至 35 被记为 65。固定回看 512 KiB 没找全 ID 时直接继续。应对未解析 ID 启动受预算约束的重建。测试 119；`src/resolver.ts:699`、`:731`。 |
| P2-02 · 小数 step_index | 关闭 | 完整值经安全非负整数校验，3.5 不消耗合法步 3。见 `src/adapters/antigravity.ts:102`。 |
| P2-03 · 检查点异步保存 | 部分 | 初读时关闭已能保留原数组。发出两次真实 service 保存请求、让测试存储反序完成，较旧的 1 覆盖了 3。dirty 在写成功前已清除，两次写入并行。串行写入，按成功持久的代次清 dirty，出错保留待写状态。测试 228；`src/worker.ts:388`。 |
| P2-04 · shutdown timeout | 关闭 | finally 清除 timeout，abort 和 shutdown 后的 OS/Node 资源检查均归零。见 `src/worker.ts:425`。 |
| P2-05 · 格式漂移诊断 | 部分 | 未识别 usage 能触发 degraded，覆盖尾段与回填。对照 Claude 审查第 23 项，三个适配器仍未记录可用的 producer 版本；现有 version 字段是面板协议版本。建议仅保存有界的版本诊断。见 `src/resolver.ts:227`、`src/adapters/types.ts:114` 和 `docs/CLAUDE_REVIEW.md:324`。 |
| P2-06 · 面板输入校验 | 关闭 | 持久化与 post 入口检查实际渲染所用的必填值、数组、行和 tuple。畸形缓存回到加载界面，原生场景无渲染错误。见 `src/panel.tsx:61`、`:82`、`:397`。 |
| P2-07 · Codex 索引失效 | 部分 | 同路径换 inode 后的父关系已正常刷新。但文件从目录消失后，find 及 subagents 继续返回旧路径。按本次目录快照同步删除 byId/parentOf/children，并在目录失效时清理其成员。内存影响计入 P1-15。测试 213；`src/resolver.ts:420`、`:461`、`:475`、`:482`。 |

**跨适配器的 P1 检查点缺口。** 只在历史区写入 usage，末尾放置两个正常的长工具结果。等待回填完毕、通过正式 checkpointList 保存、启动全新 FileStore，然后追加一条数据。三种适配器初始输出均为 12；Claude 同一 ID 更新、Codex 累计更新、Antigravity 重复步的恢复结果依次为 **27/27/24**，正确值为 **15/15/12**。自写的现代检查点也受影响。合并后的数值桶和仅由尾解析器生成的去重或差分状态来自不同位置。保存时应构造同一已提交边界的完整解析状态，同时保留最新的历史 metadata。见 `src/resolver.ts:916`、`:920`、`:933` 与参数化测试 98。

**新增 P1 性能差异。** 冻结规格要求缓存 snapshot 构建 ≤0.2 ms。纯构建在密集日志的中位数已达 0.2108 ms，16 流工作区 p95 达 0.2556 ms。snapshot 每次为同一批事件反复扫描、排序并计算 turn/sparkline，agent 和 session 行还会重复计算。建议复用按文件/时间桶维护的滚动聚合，复测同一口径。见 `src/rates.ts:74`、`:135`、`:198`、`src/engine.ts:434`、`:458`、`:480`。README 的物理路径、全窗口速率、回填和内存陈述应与修复后的可验证边界一致。

### 第二轮性能实测

Apple M2、macOS arm64、Orca 1.4.298、worker helper Node 24.23.0。四个场景分别在独立 helper 中运行。scanner 每配置预热 2 遍、测 7 遍；snapshot 与 handler 每配置预热 25 次、测 100 次。表中 RSS 与 JS heap 为显式 GC 后的十进制 MB。三个文件与第一轮摘要相同，故可以直接比较回填波动和吞吐。

| 指标 | 100 MB 合成混合 | 102.66 MB 真实 Claude | 18.45 MB 密集 | 16 流 × 96 事件 |
|---|---:|---:|---:|---:|
| 匹配行数 | 2,375 | 1,912 | 128,000 | — |
| Scanner 中位 GB/s，64 / 256 KiB | 2.835 / 5.156 | 2.254 / 2.390 | 0.365 / 0.369 | — |
| 首次 poll，ms / 冷开 live，tok/s | 0.878 / 109.1 | 1.407 / 0 | 5.677 / 3,614 | — |
| 回填总耗时，ms | 27.387 | 59.844 | 214.804 | — |
| 全部回填片数；p50 / max，ms | 12；2.026 / 2.739 | 13；4.500 / 5.616 | 37；5.502 / 5.589 | — |
| 纯 workspace snapshot p50 / p95 / max，ms | .0319 / .0535 / .0961 | .0280 / .0364 / .0650 | .2108 / .2145 / .2686 | .1667 / .2556 / .3325 |
| 纯 session snapshot p95，ms | .0423 | .0411 | .2280 | .0585 |
| 缓存切换 handler p95，workspace / session，ms | .0620 / .0477 | .0571 / .0335 | .4453 / .2228 | .2353 / .0733 |
| 最大 snapshot JSON，B | 611 | 667 | 608 | 1,868 |
| 文件未增长时 poll p95 / max，µs | 3.542 / 22.417 | 3.500 / 7.959 | 4.083 / 10.000 | 1.667 / 6.250 |
| 未增长的 100 次 poll 读取总字节 | 0 | 0 | 0 | 0 |
| 基线 / GC 后 RSS，MB | 72.55 / 88.74 | 72.56 / 88.36 | 72.56 / 132.42 | 72.42 / 93.78 |
| RSS / 存活 JS heap 增量，MB | +16.19 / +1.01 | +15.79 / +1.07 | +59.85 / +1.23 | +21.36 / +1.31 |

基准的 8 MiB 是分片字节上限；密集数据通常先用完时间预算。本次真实文件是 102,658,711 B，SHA-256 为 `7ee183e12e42edce125e7d9e715be12b1720a129ee729a1474e999cdc1896c5e`。实时面板的最大组件数为 66，计入文本和折叠后代为 **90**（上限 200）。五场景依次为 1/1、66/90、32/46、66/90、40/54。原生 mock host 的 40 次选择到树稳定，p50/p95/max 为 **1.434/1.846/3.003 ms**。活跃 16 流有 16 个真实 FD、2 个实际 Node 定时资源；四组 abort 后均是 0 FD、0 计时器、0 lease，shutdown 后的计时器增量也是 0。面板测得的是组件树提交；显示器像素呈现、宿主 5 分钟回收和安装态宿主总内存未在本轮测量。

### P1-15 的归因与对照

**固定负载有明显的运行时常驻开销。** 另用同一个 helper，提前转译生产 scanner，256 KiB 扫描块，每遍扫相同的 128,000 条匹配记录，连续 8 遍。sink 分别只计数或 JSON.parse 后只留下数值；每个采样点做两次完整 GC。下表为第八遍相对空载扫描器的增量，单位 MB。各组合在单独进程中测量。

| Helper 参数 | 仅计数 RSS / 存活堆 | JSON.parse RSS / 存活堆 |
|---|---:|---:|
| 默认 | +9.68 / +0.084 | +11.90 / +0.097 |
| `--jitless` 实验对照 | +2.49 / +0.008 | +2.56 / +0.008 |
| `--max-semi-space-size=1` 实验对照 | +9.88 / +0.084 | +12.24 / +0.097 |

默认计数进程在释放 scanner 后仍有 +9.63 MB RSS，JS 存活堆仅 +0.067 MB。该实验支持 JIT 配置、V8 和分配器行为参与 RSS 增长；它不能将完整密集 worker 的 +59.85 MB 逐页归因。原规格单独要求总 RSS ≤80 MB，本轮四组都未达到。

**文件不断更换时另有可回收的 JS 强引用。** 两个独立 helper 运行真实 CodexIndex，同一父线程、同一目录，每轮创建 64 个 rollout、刷新、删光、再刷新。对照组重复用 64 个 ID，另一组每轮使用 64 个新 ID。通过受控 mtime/时钟跨过 10 秒刷新间隔，每个点实做两次 GC。下表是目录已经清空时的结果；绝对堆值包含本实验加载 TS 的驱动，和标准 benchmark 的基线应分别比较。

| 完成轮次（0 为预热轮） | 固定 ID 残留路径 / heap MB | 每轮新 ID 残留路径 / heap MB |
|---|---:|---:|
| 0 | 64 / 7.212 | 64 / 7.211 |
| 32 | 64 / 7.386 | 2,112 / 8.039 |
| 64 | 64 / 7.398 | 4,160 / 8.721 |
| 128 | 64 / 7.673 | 8,256 / 10.068 |
| 256 | 64 / 7.449 | 16,448 / 12.764 |
| 释放索引后再 GC | 7.412 | 7.427 |

同一负载量下，固定组终点相对预热为 +0.24 MB，新 ID 组为 **+5.55 MB**。索引释放后，新 ID 组堆立刻下降 **5.34 MB**。这把一项可修正的 JS 保留问题与运行时页驻留分开了。该结果测出随不同路径数量增长的保留，不用于推算普通用户每小时的增长速度。原生测试 213 提供只需一条记录的功能性回归标准。

<details>
<summary>索引存活堆对照的本机复现方法</summary>

从插件根目录将下列代码保存到临时目录的 `codex-churn.mjs`。用独立的 worker helper 运行两次；参数分别为 `fixed`、`unique`。命令如下，最后一个参数用于选择实验组。

```sh
ELECTRON_RUN_AS_NODE=1 "/Applications/Orca.app/Contents/Frameworks/Orca Helper (Plugin).app/Contents/MacOS/Orca Helper (Plugin)" --expose-gc --experimental-transform-types /tmp/codex-churn.mjs unique
```

```js
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
const { CodexIndex, defaultRoots } = await import(pathToFileURL(path.resolve('src/resolver.ts')))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'token-churn-'))
const roots = defaultRoots({ HOME: tmp, ORCA_USER_DATA_PATH: path.join(tmp, 'orca') })
const dir = path.join(roots.codexSessions[0], '2026', '12', '08')
const parent = '00000000-0000-0000-0000-000000000000'
const unique = process.argv[2] === 'unique'
let index = new CodexIndex(roots)
let t = Date.UTC(2026, 11, 8)
const refresh = () => { t += 11_000; fs.utimesSync(dir, t / 1000, t / 1000); index.refresh(t) }
async function sample() {
  global.gc(); await new Promise(resolve => setImmediate(resolve)); global.gc()
  const { heapUsed, rss } = process.memoryUsage()
  return { heapMB: heapUsed / 1e6, rssMB: rss / 1e6 }
}
function cycle(n) {
  for (let j = 0; j < 64; j++) {
    const id = 'aaaaaaaa-0000-0000-0000-' + (1 + j + (unique ? n * 64 : 0)).toString(16).padStart(12, '0')
    fs.writeFileSync(path.join(dir, id + '.jsonl'), JSON.stringify({ type: 'session_meta', payload: { id, parent_thread_id: parent } }) + '\n')
  }
  refresh()
  for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file))
  refresh()
}
try {
  fs.mkdirSync(dir, { recursive: true })
  cycle(0)
  for (let n = 0; n <= 256; n++) {
    if (n) cycle(n)
    if ([0,32,64,128,256].includes(n)) console.log(JSON.stringify({ unique, cycle:n, stale:index.subagents(parent).length, ...await sample() }))
  }
  index = null
  console.log(JSON.stringify({ unique, dropped:true, ...await sample() }))
} finally { fs.rmSync(tmp, { recursive:true, force:true }) }
```

</details>

### 本轮失败用例索引

以下是最终 `orca plugin test` 返回的全部 18 项失败。每行的正常断言、数据构造与资源清理均在同一测试文件中。

| src/remediation.test.ts 行 | Orca 原生用例名称 |
|---:|---|
| 55 | a legitimate double-dot-prefixed component remains in the permitted directory |
| 62 | byte budget includes copying a valid long record when its newline lands just before the cutoff |
| 79 | an oversized unterminated cold EOF never becomes a committed checkpoint |
| 98 | claude restores dedupe/baseline from history when the EOF tail contains only tool output |
| 98 | codex restores dedupe/baseline from history when the EOF tail contains only tool output |
| 98 | antigravity restores dedupe/baseline from history when the EOF tail contains only tool output |
| 119 | lastMsgIds-only checkpoint finds a repeated block separated by a normal large tool result |
| 137 | a restored turn summary preserves live event-time attribution on a warm restart |
| 155 | all completions within the 10-second window contribute above the active-event ring limit |
| 170 | distinct real workspaces with the same Claude slug retain independent session totals |
| 196 | selected host-listed Codex child agrees with its own session row after rollup |
| 213 | Codex index releases disappeared rollout paths on refresh |
| 228 | older storage completion cannot overwrite a newer checkpoint after concurrent saves |
| 263 | a 5 ms scanner deadline also interrupts the forward search inside one matched record |
| 306 | replayed Antigravity steps reconcile across an EOF split longer than the boundary set |
| 320 | a future completion cannot evict valid siblings from the live window |
| 333 | a posted snapshot respects the JSON byte budget including escaped workspace path components |
| 351 | idle LAST_TURN includes the entire continuous turn after older detailed events expire |

---

## 第一轮历史记录 · 修复前

以下数据及文件行号对应第一轮源码。当前发布判定与行号以上方第二轮为准。

**CHANGES REQUIRED · 2026-12-08 · Orca 1.4.298 / macOS arm64 / Apple M2**

原生测试 **90 项，65 项通过，25 项失败**。发布阻塞项集中在历史回填、跨会话归属、事件速率和 worker 消息预算。100 MB 混合日志的正常路径较快，密集 usage 日志的最慢回填片耗时 **691.66 ms**。真实文件的已完成输出为 **618,644 token**，与 Claude 审查的独立计数吻合。

本次新增五个原生测试文件、一个本地基准脚本和本报告。受审实现来自工作目录，Git 基线 `4083be7` 尚未跟踪这些源文件。审查输入摘要为 `18c2fe8c48b652f95cfa3da14902f657dd6efe013cdfe8c42562994eeefd572e`，算法为按相对路径排序，将 manifest、tsconfig 和 src 下非测试 TS/TSX 的路径、NUL、原始字节、NUL 依次送入 SHA-256。规格依据见 [冻结产品规格](PRODUCT_SPEC.md) 和 [Claude 系统审查](CLAUDE_REVIEW.md)。

## 发布判定与修复位置

以下编号对应末尾的原生失败用例索引。P0 表示已证实的重大安全事故或广泛不可恢复的数据破坏，本次为 **0**。P1 为应阻止发布的正确性、边界或硬预算问题，P2 为局部兼容性、错误恢复及诊断问题。RSS 的结论限于受控 worker helper 进程。文件根目录问题来自静态审查。

### P1 · 17 项

| 编号 | 实测影响 | 根因位置与建议修复 |
|---|---|---|
| P1-01 | 冷开时末尾 600 KiB usage 已写入但尚无换行。实际保存 offset 614670、最终输出 1，正确为 128 和 78。 | `src/resolver.ts:588` 将未找到换行的位置设为 EOF，`src/resolver.ts:713` 在未提交尾行时结束回填。让一个扫描游标继续拥有这行，只持久化已经确认的换行边界。 |
| P1-02 | 首次打开不足 64 B 的文件，长大后被同 inode、同长度内容替换，仍然显示 19，正确为 75。 | `src/resolver.ts:566` 与 `src/resolver.ts:668` 保留短摘要，只比较原先长度为 64 的摘要。增长时校验旧前缀并补全摘要，后续相同大小改写仍走身份检查。 |
| P1-03 | Antigravity 边界处重复 step 的全量基线为 59 out，分片结果为 79，fresh 也多计 7。 | `src/adapters/antigravity.ts:93` 的最高步号仅在单个解析器内去重，`src/adapters/antigravity.ts:160` 直接相加。跨边界保留有界步号/用量记录，合并一次，然后同步尾部去重状态。 |
| P1-04 | Codex 重置后的逐步输出为 80、7、5，但累计输出变为 110，正确值 92。 | `src/adapters/codex.ts:178` 对事件使用 last usage，对 totals 却通过 `src/adapters/codex.ts:119` 加入完整的新累计基线。分别保存已记账桶和原始差分基线，检查点也保存二者。 |
| P1-05 | 两个工作区各有一份相同的 Claude 历史消息。分别选择工作区后输出为 [55,0]，正确值为 [55,55]。 | `src/resolver.ts:441` 与 `src/resolver.ts:526` 将一个所有者表交给所有工作区。按工作区约束分叉去重，在该作用域回收时清理所有者。规格上限为 512 个键，当前默认值为 32,768，见 `src/adapters/types.ts:69`。 |
| P1-06 | 一个 Claude 主会话带 26 个子流。输出、子流数和可见子行数为 [13,12,4]，正确值为 [27,26,4]。 | `src/engine.ts:235` 与 `src/engine.ts:240` 在记账前截取 12 个文件。让所有归属流参加计数，FD 由池分时复用，仅在序列化时截取可见行。 |
| P1-07 | Codex 子 rollout 同时出现在 Host 历史列表中时，规范桶合计 34，工作区 gross 却为 51。 | `src/engine.ts:372` 按父 ID 索引文件，`src/engine.ts:408` 把子 ID 误判成无文件，额外加一次 host total。分别维护文件所属父会话和已经由本地覆盖的会话 ID。 |
| P1-08 | 单流 10 秒内 120 次完成，累计 1,200 out 正确，速率却为 115.4 tok/s，正确值 120。 | `src/resolver.ts:166` 与 `src/resolver.ts:536` 第 97 个事件进入时就开始淘汰尚在窗口内的早期事件。以事件时间维护窗口和分桶，可独立限制历史明细。 |
| P1-09 | 已知请求开始时间比结束晚 1 ms，或早 600001 ms，两者均计入 350 tok/s，单流显示 700 tok/s。预期只保留总量。 | `src/adapters/claude.ts:173` 把显式非法区间与缺少请求标记都变为有效的零时长粗略事件。区分缺失和非法，后者沿用 `src/rates.ts:25` 的过滤语义。 |
| P1-10 | 最后一个 agent 结束后一秒仍显示 LIVE。两个并发子流所在 turn 的空闲速率为 50，按输出与耗时分别求和应为 100。 | `src/rates.ts:205` 先采用 10 秒窗口模式，`src/rates.ts:189` 只取最后结束的单流。根据 working 状态切换，在状态转换处冻结所选作用域的 turn 分子和分母。 |
| P1-11 | 同一滚动 10 秒内实发 39 条，上限 20。已发 20、排队 21、最新状态恢复 20 时，最终仍发出过期的 21。 | `src/worker.ts:328` 的满容量令牌桶允许突发后继续补充，`src/worker.ts:321` 在当前值等于已发值时跳过待发槽清理。使用跨面板的滚动窗口账本，每次刷新都覆盖或撤销该面板的待发值。 |
| P1-12 | 合法 UTF-8 的长模型名称让单行 snapshot 达到 4,988 B，上限 4,096 B。 | `src/adapters/claude.ts:134` 接受不受限的字符串，`src/engine.ts:522` 最后保留一个 agent，随后直接返回。给可变字段分配字节预算，最后再验证完整 JSON 包括必留字段。 |
| P1-13 | 从工作区切换到单会话，在新快照到达前，当前筛选器下仍显示工作区的 114.2 tok/s。 | `src/panel.tsx:82` 清掉 live，`src/panel.tsx:370` 仅比较持久化快照的工作区。复用缓存时同时匹配 workspace 和 selected session，否则显示加载状态。 |
| P1-14 | 8 MiB 预算被一次 24 MiB 超长匹配行扩大到 25,165,860 B。128,000 条紧凑 usage 的非末片最慢 691.66 ms，上限 8 ms。 | `src/scanner.ts:117` 只在外层边界检查预算，`src/scanner.ts:157` 的换行查找可读至 EOF，`src/resolver.ts:696` 还在同一片内同步解析所有命中。让寻找换行、处理超长行均可续跑，给解析循环加实际时间预算并让出事件循环。 |
| P1-15 | 完整 worker helper 的 GC 后 RSS，合成混合 85.39 MB、真实 85.11 MB、16 流 93.29 MB、密集 124.11 MB，均超过 80 MB。堆增量在 4 MB 以内。 | 见下方控制组。`src/adapters/types.ts:69` 的大去重表、`src/scanner.ts:197` 的缓冲及 `src/resolver.ts:536` 的事件处理是应逐项剖析的位置。先区分 V8、原生缓冲和分配器驻留，再对相同文件验收，本次未做分配归因。 |
| P1-16 | “严格限制在指定根目录”只有字符串前缀检查。manifest 能力不能限制 trusted worker 的本地文件权限。 | 静态证据为 `src/resolver.ts:43`、`src/resolver.ts:75`、`src/resolver.ts:238` 和 `src/adapters/antigravity.ts:321`。统一解析、校验许可根与目标的真实位置及文件身份，对 SQLite 路径执行同等检查。未观测到实际数据披露。 |
| P1-17 | 新 worker 从完整检查点打开没有新增数据的已结束会话，gross 307 正确，原本的 LAST_TURN、100 tok/s 和历史 peak 100 丢失。 | `src/resolver.ts:570` 只恢复使用量和部分上下文，`src/resolver.ts:750` 的检查点缺少历史峰值和已结束 turn 的分子、分母。持久化紧凑摘要，必要时从有限尾段重建时间窗口。 |

### P2 · 7 项

| 编号 | 证据 | 根因位置与建议修复 |
|---|---|---|
| P2-01 | 使用规格列出的 `lastMsgIds` 检查点时，重复块导致 100 out 变成 200。生产者自写的 `lastMsgs` 扩展版本通过。 | `src/adapters/claude.ts:89` 仅读详细条目。识别两种形状，仅有 ID 时从边界恢复已记桶，无法恢复时显式重建。 |
| P2-02 | 非整数步号 3.5 消耗步号 3，后继合法记录被跳过。结果为 100，预期 12。 | `src/adapters/antigravity.ts:145` 读取数字前缀，`src/adapters/antigravity.ts:101` 更新最高步号。仅在完整 JSON 值为安全非负整数后更新状态。 |
| P2-03 | 初始化期间立即关闭面板，已有 checkpoint 列表被写成空数组。影响下一次启动的回填开销。 | `src/worker.ts:90` 异步加载，`src/worker.ts:394` 同步发起未等待初始化的保存。串行执行加载与持久化，空且未修改的 store 不写。 |
| P2-04 | 成功 shutdown 返回后，Node 仍报告一个活动计时器。单独的 lease abort 检查确实归零。 | `src/worker.ts:404` 的 1500 ms 超时在快速保存成功后仍在等待。保存完成后清除 timeout，并合并重复的关闭保存。 |
| P2-05 | Codex 的未知 usage 结构使 unrecognized=1，但 degraded=false。 | `src/resolver.ts:201` 仅汇总解析错误与超长行。纳入尾段和回填的结构漂移计数。Claude 审查 §4 同时要求记录可获得的 producer 版本。 |
| P2-06 | 缺少 sessions 的缓存仍通过版本检查，原生 view.errors 出现 “snap.sessions is not iterable”。 | `src/panel.tsx:51` 仅验证版本和 agents。每个存储/IPC 入口验证视图所用的必需字段与数组，舍弃无效缓存并继续请求。 |
| P2-07 | 同路径的 Codex rollout 已换 inode，10 秒后旧父会话仍列出该子流，新父会话的列表为空。 | `src/resolver.ts:381` 按路径永久记忆父关系。缓存 inode/mtime，并在变化时移除旧父索引、重读文件头。 |

## 测试矩阵与执行

| 原生文件 | 通过 | 失败 | 主要覆盖 |
|---|---:|---:|---|
| `src/scanner.test.ts` | 12 | 2 | 64 KiB 边界每个内部字节切分、🚀/漢/𠀋、三种结构针、1.5 MiB 非命中、220 KiB 命中、4 MiB 闭区间上限、慢写者游标、截断及两种轮换 |
| `src/adapters.test.ts` | 11 | 7 | Claude 2.5 倍反例、请求配对、持久化与分叉，Codex 规范桶、空 info、重复、重置、模型窗口和 quota，AGY 脑目录、真实 SQLite 锁、损坏、父子归属，Tier-4 |
| `src/rates.test.ts` | 7 | 5 | 2M 历史 out 的 live=0、并行求和、45 秒 hold、状态切换、峰值下限、非法时间、24 个五秒桶 |
| `src/worker-lifecycle.test.ts` | 7 | 9 | 实际 FD 失效、29 文件 LRU、真正的三适配器分片、慢写 EOF、恢复及 checkpoint 竞争、滚动预算、最新值合并、输出字节与内容隐私 |
| `src/panel.test.tsx` | 11 | 2 | 缓存首帧、工作区事件及旧 post、Select 和表格行切换、多 agent 可展开详情、≈、占用率、空/远程状态、250/1000/4000/4000 ms 实际重试间隔、诊断和树上限 |
| 既有 `src/core.test.ts` / `src/smoke.test.ts` | 10 / 7 | 0 / 0 | 原有实现与面板冒烟基线 |
| **合计** | **65** | **25** | **90 项，零跳过、零取消** |

- `orca plugin test .` 退出 **1**。测试以 Orca 自带 transpiler 和 `orca/testing` 注册，实际测试进程为 PATH 上的 Node 26.13.1。
- `orca plugin check .` 退出 **0**。empty、liveWorkingMultiAgent、idleLastTurn、backfilling、remoteWorkspace 五个场景均无 issue 或 warning。除畸形缓存反例外，原生面板验收场景检查了 errors、warnings、refusals 和含折叠子树的序列化大小。
- `orca plugin validate .` 退出 **0**，四项能力和单个 panel 通过 manifest 校验。`node_modules/.bin/tsc --noEmit`（TypeScript 5.9.3）和 `node --check scripts/bench.mjs` 均退出 **0**。
- canary 用例实际启动测试 worker、处理包含 prompt、assistant 和 tool 字段的合成流，注入缺失 transcript、损坏 JSON 和失败的 Host history 调用。核验了非空 post、使用量、degraded、非空检查点及 worker 日志，canary 未出现。SQLite 用例读写的仅是临时测试库，读端遇到独占锁会返回已缓存行，遇到坏库仍能发现脑目录。
- UI 还用原生模型在 light/dark 和 260/300/340 px 检查列可见性，在 360 px 校验 Updated 列，8 个 agent、每个 4 个子流的可展开树通过 ≤200 节点断言。首帧用单独挂载真实组件证明所需 worker 回包数为零，再用完整 setup 检查 stale 到 live 的替换。

## 性能和资源

本机运行 `node scripts/bench.mjs`。可用 `node scripts/bench.mjs --real "/absolute/session.jsonl"` 固定实测样本。默认选取本机 Claude 项目目录中五分钟未修改、最大且 ≤256 MiB 的主会话 JSONL。报告以 SHA-256 识别文本，脚本仅读取真实文件。测试数据、转译结果均放在临时目录并在结束时删除。

基准将生产 TS 预先转译，在独立的 Orca worker helper（Orca Helper (Plugin)，Node 24.23.0）进程运行，编译器和 GUI 测试包位于其他进程。每个 scanner 配置预热 2 遍、测 7 遍，吞吐使用逻辑文件字节 / 中位耗时。回填计时覆盖完整解析与合并，每片之间 `setImmediate`。单文件冷开指新 store + 已预热的 OS 文件缓存。纯 snapshot 构建和经过 `telemetry.select` 的缓存切换分别预热 25 次、测 100 次。p95 使用最近秩。MB/GB 为十进制，KiB/MiB 为二进制。

| 测量项 | 100 MB 合成混合 | 102.66 MB 真实 Claude | 18.45 MB 合成密集 | 16 流 × 96 事件 |
|---|---:|---:|---:|---:|
| 命中记录数 | 2,375 | 1,912 | 128,000 | — |
| scanner GB/s，64 / 256 KiB | 2.850 / 5.171 | 2.260 / 2.394 | 0.368 / 0.372 | — |
| EOF 首次 poll，ms | 0.773 | 1.304 | 5.797 | — |
| 初次 attach 的 live，tok/s | 109.1 | 0 | 192 | — |
| 回填结束，ms（含首 poll 与片间让出） | 28.07 | 59.33 | 1,312.01 | — |
| 非末回填片数，中位 / 最慢 ms | 11 · 2.12 / 2.69 | 12 · 4.41 / 5.96 | 2 · 372.91 / 691.66 | — |
| workspace snapshot 构建 p50 / p95 / max，ms | .022 / .031 / .076 | .024 / .031 / .072 | .021 / .029 / .049 | .078 / .106 / .154 |
| 单会话 snapshot 构建 p95，ms | .027 | .032 | .022 | .046 |
| 缓存选择 handler，workspace / session p95，ms | .048 / .046 | .057 / .035 | .043 / .027 | .164 / .073 |
| 所测快照最大 JSON 字节 | 611 | 667 | 602 | 1,868 |
| 未增长文件 poll p95 / max，µs | 4.50 / 8.75 | 3.67 / 9.25 | 5.42 / 12.88 | 1.33 / 5.50 |
| 未增长文件读取字节（100 次） | 0 | 0 | 0 | 0 |
| 基线 / 稳态 RSS，MB | 72.56 / 85.39 | 72.53 / 85.11 | 72.56 / 124.11 | 72.61 / 93.29 |
| 稳态 RSS / JS heap 增量，MB | +12.83 / +0.94 | +12.58 / +1.00 | +51.54 / +2.21 | +20.68 / +1.26 |

真实文件为 102,658,711 B，摘要 `7ee183e12e42edce125e7d9e715be12b1720a129ee729a1474e999cdc1896c5e`。合成混合为 100,000,000 B，摘要 `687607bd0bf767f0e6049ec94e68f41baa2361761f712c12a41bad2989d75c6c`，规范桶精确等于 [4000,1600,0,240000,0]。密集样本为 18,448,890 B，摘要 `3eb39f75505dbba396f2214b43d83b741f6cdf0d0516b86954ae02c76ef625b9`。每行包含有效 usage，这组数据刻意提高匹配密度。≥1 GB/s 是混合长行目标，密集样本的主要发布问题是阻塞时长和内存。

**生命周期。** 在 16 流条件下，打开时池内 FD 16、`/dev/fd` 实际增量 16、Node 计时资源增量 2（调度和 lease）。最后一次 abort 后实际 FD、计时资源、lease、池计数均为 0。随后显式 deactivate/shutdown 返回时单独多出一个短期计时器，见 P2-04。空 helper 单独运行 GC 后为 70.14 MB，表内各组基线包含基准驱动和基础模块。报告的稳态值均经显式 GC，未包括编译和场景截图开销。

**面板。** 官方五个场景的序列化节点（组件 / 含文本及折叠后代）依次为 empty **1/1**、live **66/90**、idle **32/46**、backfill **66/90**、remote **40/54**。原生 mock host 的 40 次 session 切换，从调用 Select 到新标题出现并 settled，中位 **1.39 ms**、p95 **1.70 ms**、最大 **2.99 ms**。这个观测点是组件树提交。安装态显示器像素呈现、六张主题/宽度截图、持续空闲 CPU <0.01%、5 分钟后宿主进程回收，以及真实部署时的总 RSS 仍待宿主级验收，本审查没有改动 Orca 安装状态。单机时延和内存值反映这次负载与运行时。

## 全模块核对

| 模块 | 已核对的契约和剩余差异 |
|---|---|
| `orca-plugin.json`、`README.md` | trusted-worker、右侧单面板、四项能力、无 events/status bar 符合。README 对 IPC 上界、物理路径约束、最近 turn 的描述受上述失败影响。 |
| `src/scanner.ts` | 对完整命中行解码，原始 Buffer 寻找换行和针，重叠与慢写游标通过逐字节测试，P1-01、P1-02 的责任位于 scanner 与文件管理的接口，扫描预算见 P1-14。 |
| `src/adapters/types.ts` | 规范桶中 think 为 out 的子集，gross 与缓存率公式一致。workspace 去重表作用域和容量见 P1-05。 |
| `src/adapters/claude.ts` | 2–5 个内容块、usage 增减、user/tool 排除、正常请求时间配对均验过。P1-05、P1-09、P2-01 影响作用域、异常时间和恢复。 |
| `src/adapters/codex.ts` | 缓存扣除/归零、重复、空 info、窗口、模型、quota 与父子 rollout 通过。重置累计基线见 P1-04，host 与文件重复归属见 P1-07。 |
| `src/adapters/antigravity.ts` | input 保持 fresh、粗粒度 floor、DB/-wal mtime 与 10 秒频控、只读连接即时关闭、URI/父子连接、锁及损坏路径通过。步号有效性与切片重叠见 P1-03、P2-02。 |
| `src/resolver.ts` | 实际 29 个文件按最近增长调度，池内 ≤16，已测关闭后的 EBADF。偏移提交、文件身份、检查点摘要与历史事件环见 P1-01/02/08/17。Codex 父索引失效问题见 P2-07。 |
| `src/rates.ts` | 纯函数的峰值下限、非法时间、10 秒并发和、30 秒流速、2M 历史零 live、45 秒 hold、24 桶均有原生断言。进入/离开该模块的语义差异见 P1-08 至 P1-10。 |
| `src/engine.ts` | Host 列表匹配、remote 及 Tier-4 totals、会话筛选和 compact schema 有覆盖。记账前裁剪、子流重复归属、弱字节终止条件分别见 P1-06/07/12。 |
| `src/worker.ts` | attach/poke/select 实际注册，abort 释放、存储写入和异常 Host 返回有运行证据。长 lease 设计为 95 s，应答 timeout 为 120 s，本次用实际 abort 结束 lease。P1-11、P2-03/04 需要修正。 |
| `src/protocol.ts`、`src/format.ts` | 版本化 snapshot、typed 请求、bucket tuple、纯格式化与进度条/百分比走原生 caller。静态 TS 类型不校验磁盘与 IPC 输入，见 P2-06。 |
| `src/panel.tsx`、`src/fixtures.ts`、`src/panel.check.ts` | 原生控件、scope 切换、表格折叠、remote/empty、上下文进度和 unavailable 回退通过正常路径，错配缓存和畸形缓存分别见 P1-13、P2-06。指标由测试生成或使用已有合成 fixture，实测 transcript 内容未写入仓库。 |

## 原生失败用例索引

每行给出 Orca 实际报告的测试名称、测试文件行号及上文的根因编号。同一参数化测试可产生多个独立失败。所有断言保留正常失败语义。

| 根因 | 测试位置 | 原生测试名称 |
|---|---|---|
| P1-05 | `src/adapters.test.ts:88` | independently selected workspaces each retain their own copy of a historical Claude message |
| P2-01 | `src/adapters.test.ts:117` | documented lastMsgIds-only checkpoint suppresses an unchanged repeated content block |
| P1-06 | `src/adapters.test.ts:159` | 26 discovered Claude children contribute to totals even when only four rows are displayed |
| P1-04 | `src/adapters.test.ts:172` | Codex reset uses last_token_usage even when new cumulative baseline is larger than the step |
| P1-07 | `src/adapters.test.ts:196` | Codex child listed by host and by parent rollout contributes once to workspace gross |
| P2-02 | `src/adapters.test.ts:220` | Antigravity fractional step_index cannot consume the valid integer step |
| P2-07 | `src/adapters.test.ts:281` | replaced Codex rollout refreshes the line-zero parent and removes the old index entry |
| P1-13 | `src/panel.test.tsx:90` | pending filter selection never displays previous scope totals under the new selection |
| P2-06 | `src/panel.test.tsx:101` | incomplete persisted snapshot recovers to the loading state without a render exception |
| P1-08 | `src/rates.test.ts:30` | every event in a busy ten-second window contributes after more than 96 completions |
| P1-10 | `src/rates.test.ts:64` | working → waiting/done switches to LAST_TURN immediately after completion |
| P1-10 | `src/rates.test.ts:71` | idle turn ratio includes parallel streams participating in the same turn |
| P1-09 | `src/rates.test.ts:106` | invalid explicit Claude request interval (-1 ms) contributes tokens only |
| P1-09 | `src/rates.test.ts:106` | invalid explicit Claude request interval (600001 ms) contributes tokens only |
| P1-14 | `src/scanner.test.ts:100` | one backfill slice cannot scan an entire 24 MiB oversized matched record |
| P1-02 | `src/scanner.test.ts:124` | head digest rotation still works when a file was first opened below 64 bytes |
| P2-03 | `src/worker-lifecycle.test.ts:86` | abort during initial checkpoint read preserves existing persisted history |
| P2-04 | `src/worker-lifecycle.test.ts:102` | successful shutdown releases its real deadline timer before returning |
| P2-05 | `src/worker-lifecycle.test.ts:109` | unknown usage schema raises a visible degradation indicator |
| P1-17 | `src/worker-lifecycle.test.ts:120` | a resumed idle file preserves its last turn and historical peak after worker reap |
| P1-03 | `src/worker-lifecycle.test.ts:145` | antigravity 256 KiB EOF attach and multiple 8 MiB slices match independent full scan |
| P1-01 | `src/worker-lifecycle.test.ts:175` | large cold attach inside an unterminated usage line keeps it pending until newline |
| P1-11 | `src/worker-lifecycle.test.ts:212` | strict rolling 10 s budget caps burst plus refill at twenty across worker posts |
| P1-11 | `src/worker-lifecycle.test.ts:225` | a pending update reverting to last published value cannot post superseded data |
| P1-12 | `src/worker-lifecycle.test.ts:231` | payload hard limit includes Unicode model text and escaped JSON bytes |
