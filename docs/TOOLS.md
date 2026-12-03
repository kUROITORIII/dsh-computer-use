# 工具清单（版本以 `package.json` 为准）

20 个 `computer_*` 工具，全部在 `index.js` 里用 `ctx.tools.register` 注册，名字前缀是常量 `TOOL_PREFIX = 'computer_'`。

**这一页是「细节」，不是每轮都要读的。** 0.30.30 起，模型每轮只带一句工具说明和一段判断表（`GUIDANCE`，约 2.6k 字符，长度随版本变），参数长解释、成本、返回形状、坑都在这里，需要时再读。改工具描述时记住：判断表里删掉哪一条，模型就可能选错工具。

「参数」列只列常用项，完整 schema 以运行时的工具定义为准；「暂停时」列说明 `Ctrl+Alt+Q` 暂停后还能不能用。

暂停只拦**输入类**：`index.js` 里 `ACTING_OPS = { click, drag, scroll, type, key, uiact, focus }`。其余（读、OCR、文件、剪贴板）不受暂停影响。

## 一、看（先试这些，别一上来就截图）

| 工具 | 作用 | 常用参数 | 成本 | 暂停时 |
| --- | --- | --- | --- | --- |
| `computer_look` | 首选观察方式：列 UI 自动化控件树（路径/类型/名字/可用动作/坐标），树太薄时自动退到 OCR，再退到截图 | `window` 句柄、`depth`(6)、`limit`(60)、`image: auto\|always\|never`、`ocr: auto\|never` | 控件树是文字，最便宜；`image:"always"` 才花钱 | 可用（只读） |
| `computer_ocr` | 系统 OCR，按行返回文字 + **物理屏幕坐标**（可直接配 `space:"screen"` 点击） | `window`、区域 `x/y/width/height`、`lang`、`scale`(1–3) | ≈15 token/行，`ocrMaxLines` 截断（默认 60 行）；`scale` 放大后再识别，坐标已除回原比例 | 可用 |
| `computer_screenshot` | 拍桌面或单个窗口 | `monitor`、`window` | 1596×898 ≈ **1.8k token**；像素没变时只回一行字（`dedupeShots`） | 可用 |
| `computer_zoom` | 只放大一块区域，返回原生分辨率；放大后的图就是下一次点击的坐标系 | `x/y/width/height`、`window`、`space` | 与面积成正比（834×111 ≈ 100 token） | 可用 |
| `computer_monitors` | 列出显示器：序号、是否主屏、屏幕范围 | — | 极小 | 可用 |
| `computer_windows` | 列出可见顶层窗口：句柄、标题、进程、范围 | — | 每窗一行 | 可用 |
| `computer_wait` | 等界面稳定，而不是截图轮询：`element` 等控件出现/消失、`stable` 等画面不再变、`pixel` 等某区域变/不变。0.30.38 起整段等拆成 ≤800 ms 一片执行、片间让出，长等待不再把 helper 队列占死（别的会话截图不会被它堵到超时） | `mode`、`name`、`state`、`x/y/width/height`、`timeoutMs`、`threshold` | 成功时几乎免费 | 可用 |

> 观察顺序的经验值：`look` → 控件少于 `uiaMinControls`（3）个或完全没有 → `ocr` → 读出的行少于 `ocrFallbackLines`（6）→ 才 `screenshot`。

### 变化矩形：只回「变了的那一块」（0.30.31 起；0.30.33 改回图内坐标）

同一目标再次截图时，host 会和**上一次同一目标的缓存位图**逐像素比（C# 里做，3.5M 像素十几毫秒；同样一帧 PowerShell 循环实测 2,922 ms）：

- 变化框 + 24 px 外扩，裁剪像素 ≤ 下采样后整帧的 35% 且宽度不超过 `maxWidth` → 裁成 **1:1** 的图回给模型（`crop.x/y` 报的是这一块在屏幕上的位置，只供摘要说明）。0.30.33 起门槛按**下采样后**的面积算：2560 宽屏下整帧只剩 39%，按全分辨率算 35% 的裁剪图约等于整帧 90% 的 token；3840 屏上甚至会比整帧还贵。
- 否则照旧回整帧。像素全同仍是「不附新图」那条。
- 全屏截图会**忽略最外 64 px**：那是本插件自己的边光，它在动，会把变化框拉成整条边。
- **坐标规则和所有图一样：读的是「这张图的像素」，(0,0) 是裁剪块的左上角。** 0.30.31–0.30.32 曾把裁剪图改成「按整屏绝对像素」，结果和模型手里其它图（整帧、zoom）的读法相反，忘加原点时只在少数窗口原点够偏的情况下才会被拒；0.30.33 退回「图内坐标 + 偏移」，1:1 只保留一个换算关系。

实测（0.30.31，host 层，不经 DSH）：DSH 窗口 2149×1254，悬停一行侧栏后 B 回 `546×668` 的裁剪图 + 原点 `(311,596)`，24,422 字节；同一窗口整帧图是 1596×931。`crop.changed` 记的是变了多少像素（这次 3,491，占整帧 0.13%）。

DSH 里端到端也是同一组数：整帧 1596×931 → 悬停后回 `1276×704`、原点 `(318,596)`、变化 10,338 像素（0.4%）。**0.30.33 起这一例会回整帧**：1276×704 在 1596 宽的帧上占 65%，超过「下采样后 35%」的门槛——以前那 0.4% 的变化之所以能裁成 1276 宽，是因为门槛按全分辨率面积算。坐标换算不变，只是图更大。

## 二、动（暂停时全部拒绝）

| 工具 | 作用 | 常用参数 | 备注 |
| --- | --- | --- | --- |
| `computer_click` | 移动指针并点击；`button: move` 只移动不按。**小控件、重复控件用 `target` 或 `anchor`**，不要用坐标 | `x, y`、`target`（`{text/role/path/window}`，按控件名点它的中心）、`anchor`（该行的文字）、`dx/dy`（相对文字**中心**/垂直中心的偏移）、`match`、`button`、`clicks`、`space`、`allow_stale` | 坐标空间写错会**被拒绝**（越界不夹取）；超过 `coordinateTtlMs`（默认 15 s）的图会被拒绝，确认没动就传 `allow_stale:true`；纯坐标会**吸附**到附近唯一控件的中心；`target`/`anchor` 命中 0 个或多个都报错并列出候选；结果给出**实测落点 + 命中 + 是否重试**，画面没变化会额外提示 |
| `computer_drag` | 按住拖到另一点 | `from_x/from_y/to_x/to_y`、`button`、`space` | 选文字、拉分隔条、拖文件；结果里带 `命中（拖动起点）：…` |
| `computer_scroll` | 在当前指针位置或指定点滚动 | `direction`、`amount`(1–30)、`x/y`、`space` | — |
| `computer_type` | 往控件写文字；给 `window`+`path` 时走 UIA 直接写，**不抢焦点、不动指针** | `text`、`window`、`path`、`mode: append\|replace`、`snapshot`、`submit` | 中文/Unicode 走剪贴板粘贴；`submit` 需要焦点。0.30.38 起打完把原剪贴板内容还回去（原内容是文字就还文字；不是文字时整份还原；原来为空就清空）；打进去的字**按系统约定**声明不进 Win+V 历史（本机没开剪贴板历史，未实测） |
| `computer_key` | 按一个键或组合键 | `spec`（`ctrl+shift+s`、`enter`、`f5`）、`repeat`(1–20) | 快捷键优先于点菜单 |
| `computer_ui` | 按控件路径操作：`list/invoke/select/toggle/expand/focus/value/click` | `action`、`path`、`window`、`snapshot`、`value`、`depth`、`limit` | 传 `snapshot` 时路径过期会 **STALE_REF** 拒绝，而不是点到替身控件上 |
| `computer_focus_window` | 把某个窗口提到前台 | `handle` | 输入前常用 |
| `computer_sequence` | 一次执行最多 24 个已想好的步骤，最后只拍一张图 | `steps[{action: click/drag/scroll/type/key/focus/wait/expect, …}]`、`capture`、`window` | 中途失败就停在失败步并说明是哪一步；比逐步调用省掉十几次截图。**`expect` 是条件等待**（见下）：`{action:"expect", text, role?, timeoutMs?, state?}`，等文字出现/消失，≤5 s、每条 ≤3 个、含它时整条 ≤8 步，超时即停；**每个 click/drag 步骤各自带自己那一行 `命中：…`**（一步一行，不合并） |

### 「落点 / 命中」那两行（0.28.0 起）

点击、移动指针（`button:"move"`）、拖拽起点之后，结果里会说明这一下到底落在哪：

```
Clicked left at target Button「保存」 = screen (268, 211).
落点 (268, 211)；命中：Text「保存」 in 「记事本」
```

- **落点**是点击后 `GetCursorPos` 的**实测值**，不是请求值：窗口拒绝移动、显示器边界、系统吸边都会让它与请求不同。
- **命中**取自 UI Automation 的 `ElementFromPoint`，**在动作之后取**：菜单、浮层、焦点都是这一下才出现的。
- 落点不在目标矩形内会写 `⚠ 落点 … 不在目标矩形 … 内`；点到插件自己的浮层会单独提示；画面指纹前后一致会写「这一小块画面没有变化」。
- 吸附发生时多一行 `吸附到 Button「小」 中心（-16, +0）`——说明你给的坐标被拉到了控件中心。
- `target`/`anchor` 的落点核对用的是**目标矩形**，所以它比纯坐标多一层保证；纯坐标只有在吸附成功时才有矩形可核。

### 危险点击、陈旧图、命中失手（0.30.22 起）

- **危险名字护栏**：目标名（或吸附到的控件名）命中「删除 / 清空 / 覆盖 / 发送 / 提交 / 支付 / 结账 / 卸载」时，没有 `confirm:"yes"` 直接拒绝。护栏只管 click，不管键盘。
- **`allow_stale` 不是放行**：它只跳过「这张图多久了」，仍会拿截图时的全分辨率位图重拍目标矩形逐像素比对，差异 > 0.5% 就拒。浮层类目标别靠它——正确姿势是一次 `computer_sequence` 连做截图→点击→截图。
- **`snapshot` 过期**会 `STALE_REF` 拒绝，而不是落到接替它的控件上。
- **命中失手是间歇性的**：热起来以后空闲 5 秒也会失手（实测 10 轮 2 轮）。宿主在命中矩形 ≥ 所在窗口可见面积 90% 时 20 ms 内重问，最多 2 次；只有真重问过才带 `coldRetries`（重问次数）/ `coldStill`（问完仍是整窗容器）。`coldStill:true` 时结果会明说「没做落点核对」，这时候别把结果当已核对。
- **截图可能漏掉硬件加速或提权窗口**（游戏、部分播放器）：点不到时先重看一眼再重试，不要连点。

### 条件等待 `expect`（0.30.32 起）

「点开菜单 → 等它出来 → 点其中一项」以前只能拆两次调用（每次带一张图），「等」还只能盲等毫秒。现在一个 `expect` 步骤就够：

```
{action:"expect", text:"保存", role?, timeoutMs?:3000, state?:"present"|"absent", window?}
```

- **先树后字**：先问控件树（`find`），没命中再用 OCR 按行找。只信树不行——DSH 窗口的树会薄到只回 197 个元素、漏掉侧栏，纯树版本会一直超时。
- **上限**：单个 `expect` ≤5000 ms（默认 3000）；一条 sequence ≤3 个 `expect`；含 `expect` 的 sequence ≤8 步。三种超限**在执行前拒绝**，一个动作都不发。
- **超时=失败**：停下整条批量，报预算/实际耗时/探了几轮/最后一轮看到什么，并明说「后续步骤没有执行」。
- **没有 if / 循环 / 变量 / 值断言**。它只会「等这个条件成立，然后继续」，写完即止。

实测（2026-11-29，0.30.32）：
- 树命中 `expect{text:"Opus"}` → **0.2 s / 1 轮**（`Button「模型：Opus 5.5 高」`）；
- 只有 OCR 能命中时 → **0.6 s / 1 轮**（`文字「文档」`）；
- 两步连跑 `Ran 2 of 2`，第一步等到、第二步真的执行了（有落点与命中行）；
- 超时：预算 800 ms、实际 **3.1 s**、1 轮——一轮探测本身（大窗口 OCR）就会越过预算，所以报错里同时给预算和实际耗时；后续步骤没有执行。

代价：一轮探测是"一次 find（60–280 ms）+ 每两轮一次 OCR（大窗口 0.6–3 s）"，所以它省的是**一次调用和一张图**，不是时间。



## 三、重复/小控件：用 target 或 anchor，不要用坐标

一屏 20 个一模一样的开关时，坐标只差几个像素就是另一个插件——这是真实踩过的坑（插件页里点错行）。0.28.0 起优先按名字点：

```
computer_click { target: { text: "保存", role: "Button" } }     # 控件树里唯一命中 → 点它的矩形中心
computer_click { anchor: "dsh-pet", dx: 910 }                  # 没有 UIA（canvas/网页截图）时按 OCR 行点
```

规则：

1. `target` 在**控件树**里按名字找（`text` 子串、可选 `role`、或精确 `path`），点 `BoundingRectangle` 的中心；同名按钮与它的文字会一起命中，**优先取可交互容器**，真正多个独立候选才拒绝并列出；
2. `anchor` 走 OCR（在最后截图的窗口里找，或 `window: 0` 找整屏），原点是行文字的**中心**（0.28.0 之前是左缘，会系统性偏左半个字）；
2. 命中 **0 行** → 报错，并把该窗口读到的前 5 行贴出来，说明"这个目标没有可读文字，改用 computer_look 或截图坐标"；
3. 命中 **多行** → 报错，把候选逐行列出，让你用更长的文字或 `match` 指定——**不会替你选第一行**；
4. 候选行会先用 UIA 探一下"这一行文字位置上压着的是什么"：`[0] 控件 Button「放大」 @2330,103` 是控件（Button/MenuItem/Hyperlink/CheckBox/RadioButton/TabItem/ComboBox/Edit），`[1] 文本 Text「放大」 @…` 是正文/容器（Text/Document/Pane/Group/Custom），`[2] 其他 …` 是其余类型，`未取到` 表示这一行没探到。**排序规则是控件在前、文本在后，`[i]` 就是 `match` 的编号**——所以正文里出现同一句话时，`match:0` 会更可能落在按钮上而不是聊天记录里（Chromium 类应用有时把一个按钮仍报成 `Group`，那时就只能按原顺序排，这是已知边界）；
5. 探测失败（超时、没有 UIA）就退回 OCR 的原顺序，不报错——**"多行必须拒绝"这条规则在两种情况下都不变**；
6. `computer_sequence` 的 click 步骤支持同样的 `anchor/dx/dy/match`，所以批量里也不会因为坐标漂移点错行。

0.30.26–0.30.29 补的四件事（都在 `target` 上）：

- **`target` 走宿主的 `find`**（`FindAll(Descendants)` 整棵子树按名字搜），不是按 `depth` 走 `uitree`——DSH 侧栏那一行在第 13 层，`uitree` 走到 12 层就停，永远找不到。
- **`exact: true`** 只认整串相等的名字。注意 `readTargetSpec` 是白名单：只往 args schema 里加参数会被静默丢掉，必须同时加进那个函数。
- **同名唯一优先**：候选多于 1 个时，名字整串等于 `text` 的若恰好 1 个就直接选它；恰好 0 个或 2 个仍拒绝。`role` 在 `find` 与 `uitree` 两条路径上都按不分大小写比较。
- **`within` 把候选范围限死**：给 `{x,y,width,height}`（物理屏幕像素），或给控件描述 `{text,role}`（用它的矩形当范围）。OCR 行按**中心点**判定在不在范围内；`within` 只改候选池，不改落点规则（仍点文字中心 + `dx/dy`）。实测 0.30.29：`anchor:"DSH-Context"` 在窗口标题和侧栏各有一处 → 不带 `within` 报「命中 2 个」拒绝；带 `within:{x:294,y:46,width:300,height:1261}` 落 (395,660)，带 `within:{text:"会话",role:"Tree"}` 落 (404,660)，都在侧栏同一行内（差 9 px 是裁图当范围时的位移，正常）。这条证明的是**候选收敛**（多行 → 一行），**不是**「正文劫持被修好」——那两次观测已撤回（PIT-16）。实测于 **0.30.29 本机**，未进 ClickLab 自动回归。

没有文字可认的重复图标（工具栏）：先用 `computer_look` 拿 UIA 路径，用 `computer_ui` 按控件名操作；两条路都走不通时，明确告诉用户"这两个目标无法区分"，而不是猜一个。

## 四、文件、剪贴板与状态

| 工具 | 作用 | 常用参数 | 暂停时 |
| --- | --- | --- | --- |
| `computer_files` | `list/read/copy/move/mkdir/delete/download`；读文件前几 KB、下载 URL 到本地 | `action`、`path`、`to`、`recursive`、`overwrite`、`url`、`permanent`、`confirm` | 可用（`delete` 默认挪 `_trash`；`permanent:true` + `confirm:"yes"` 且在白名单里才真删；`move`/`download` 目标存在时默认报错） |
| `computer_clipboard` | 读/写系统剪贴板 | `action: get\|set`、`text` | 可用 |
| `computer_progress` | 上报长任务进度：浮窗显示 `[3/8] 正在…`，并追加到 `%DSH_HOME%/computer-use-journal.md` | `step`、`total`、`label` | 可用
| `computer_result` | 记一条「点完之后实际发生了什么」（下载排队/进行中/完成/失败/未知），写进点击日志并用 clickSeq 关联到那次按下；evidence 为空时只允许 unknown | outcome、subject、source、evidence、clickSeq | 可用 |
| `computer_paused` | 读/切暂停开关 | `action: status\|pause\|resume` | 可用（它就是管这个的；`resume` 只应在用户明确说继续时用） |

## 五、成本速查

| 动作 | 量级 |
| --- | --- |
| 常驻说明（每轮都付，不进这个文件） | 判断表 **2,609**（0.30.41 实测）+ 工具描述 2,574 + 参数描述 6,037（后两项是 0.30.32 实测，之后只改过几十字符级的措辞）≈ **11.2k 字符**；0.30.29 及以前是 **18.7k**。逐字重测请按 `index.js` 里 `GUIDANCE` 常量长度现量 |
| 一张默认截图（1596 宽） | ≈1.8k token |
| 一次 OCR（满 60 行） | ≈0.9k token |
| 控件树（`look`，20 个控件） | ≈0.3–0.6k token |
| 一次 `zoom`（834×111） | ≈0.1k token |
| 一次 `ui/windows/monitors/wait` | 几十到几百 token |

改大 `maxImageWidth` 只会更贵：1596 正好贴模型的 patch 网格（38×42）。要看细节请用 `computer_zoom`，别整屏重拍。

## 六、返回值的统一形状

- 观察类工具最后都渲染成一段**文字摘要**（有的附图片卡片）；`computer_files` 的读文件返回前几 KB 文本。
- 出错时带稳定的错误码前缀：`DESKTOP_HELPER_*`（PowerShell 那层）、`STALE_REF`（快照过期）、暂停中的拒绝信息（含恢复方式）。
- `computer_sequence` 失败时会指出**第几步**失败，并把该步的 `space`/坐标一并回显，方便判断是"点错了"还是"空间写错了"。
- 动作类结果的第一行永远是"做了什么、落在哪个屏幕点"，之后**另起一行**给 `命中：…`（点击/移动/拖拽起点各一行）；两者不合并，这样"坐标对了但打到别的东西上"一眼就能看出来。
- OCR 结果的第一行说明语言、行数与是否放大（`（放大 ×2 后识别，坐标已除回原比例）` / `（放大失败，按原尺寸识别）`），之后每行是 `「文字」  @x,y 宽×高`（物理屏幕像素）。

## 七、0.30.33 的行为变化（一次复核修复）

| 变化 | 以前 | 现在 |
| --- | --- | --- |
| `anchor` 的 `dx/dy` | 0.30.0–0.30.32 被丢掉，点在文字中心 | 真正生效，落点 = 文字中心 + `dx/dy`，结果行写明偏了多少 |
| 危险词护栏 | 只覆盖 `target` 与开吸附时的纯坐标；`anchor`、`computer_ui`、关掉吸附后的坐标点击都绕过 | `target` / `anchor`（文字 + 落点控件名）/ `computer_ui`（控件名）都过词表；`sequence` 步骤 schema 补了 `confirm`，以前护栏教模型加、schema 却不收 |
| `computer_ui` 动作 | 不查名字、不走 approval、标成并发安全 | 查名字、走 approval（`once-per-session` / `every-action` 会问）、非并发安全 |
| `computer_sequence` | 每一步直接调动作，跳过 approval；超出步数静默截断 | 开头按清单问一次 approval；超限**执行前**拒绝 |
| `expect state:"absent"` | `resolveTarget` 抛任何错都算「不在」，OCR 失败被吞 | 三个证据齐了才回「不在」：树扫到了元素且 0 命中、OCR 读成功且没这段字；给了 `role` 就不走 OCR |
| `wait mode:"element"` | 用 `uitree depth 8`，Electron 第 13 层的控件看不见 | 改用 `find` 整树搜；`disappear` 要求树确实扫到过东西 |
| 坐标越界 | `space:"screen"` 与「还没截过图」两条路不查边界，越界值被钳到屏幕角 | 两条路都按真实显示器范围拒绝 |
| 窗口尺寸变化 | 15 秒内最大化/还原后，旧图坐标按新尺寸拉伸 | 尺寸差超过 1 px 就拒绝，要求重截 |
| `drag` / `scroll` 的 `allow_stale` | 只跳过时效，不比对像素 | 和点击一样比对起点那一块 |
| 目标被盖住 | `target` 照样点矩形中心 | 落点上压着另一个可交互控件且不相交 → 拒绝并说明压着谁 |
| 连续失败熔断 | 全插件一个计数，两个会话互相影响 | 按会话分开 |
| 动指针之前（0.30.34） | 目标窗口没在最前也照发，点击落到盖在上面的窗口里却报成功 | 读一次前台窗口，不是目标就等 120 ms 再读，仍不是就**拒点**并报出前台是哪个窗口 |
| 整屏截图的灰块（0.30.35） | 停靠窗口（DSH 自己）和过期的预览矩形都会被涂灰，看不到面板内容 | 只抹「此刻真的还在屏上」的截图预览；停靠窗口一律不抹 |
| 文件删除（0.30.36） | `delete` 是 `rm -r` 硬删，`move`/`download` 静默覆盖 | `delete` 默认挪 `_trash` + 记 `INDEX.md`（7 天可放回）；真删要 `permanent:true` + `confirm:"yes"` 且在白名单；覆盖要显式 `overwrite:true` |
