<div align="center">

<img src="docs/assets/banner.webp" alt="Khalid_Agent Banner" width="100%" />

# Khalid_Agent

**منصة وكيل ذكاء اصطناعي محلية للبرمجة والمحادثة (تطبيق سطح مكتب + CLI)**  
تعمل مع **أي مزوّد متوافق مع OpenAI API** دون حد لعدد المزوّدين: OpenAI وOpenRouter وAnthropic وGemini وDeepSeek وGroq وMistral وxAI وTogether وOllama وLM Studio أو أي رابط مخصص.

*A local-first AI coding agent platform (**Desktop App + CLI**) that works with **any OpenAI-compatible provider**, with no limit on how many you add.*

<p>
  <a href="https://github.com/Khalid11-coder/Khalid_Agent/releases/tag/v0.2.5"><img src="https://img.shields.io/badge/release-v0.2.5-00d4ff?style=for-the-badge" alt="Latest Release v0.2.5" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22.12-339933?style=for-the-badge&logo=nodedotjs&logoColor=white" alt="Node >=22.12" />
  <img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Electron%20%2B%20React-Tailwind%20v4-47848F?style=for-the-badge&logo=electron&logoColor=white" alt="Electron + React + Tailwind" />
  <img src="https://img.shields.io/badge/SQLite-WAL%20%2B%20FTS5-003B57?style=for-the-badge&logo=sqlite&logoColor=white" alt="SQLite WAL + FTS5" />
  <img src="https://img.shields.io/badge/UI-Arabic%20RTL%20%7C%20English%20LTR-6d8cff?style=for-the-badge" alt="Arabic RTL and English LTR" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow?style=for-the-badge" alt="MIT License" /></a>
</p>

<p>
  <a href="#features">المميزات</a> ·
  <a href="#quick-start">التشغيل السريع</a> ·
  <a href="#desktop">سطح المكتب</a> ·
  <a href="#cli">أوامر CLI</a> ·
  <a href="#tasks">المهام القابلة للاستعادة</a> ·
  <a href="#security">الصلاحيات</a> ·
  <a href="#extensions">الإضافات</a> ·
  <a href="#architecture">البنية</a> ·
  <a href="#roadmap">خارطة الطريق</a>
</p>

</div>

---

<a id="features"></a>

## ✨ أبرز المميزات · Key Highlights

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🌐 مزوّدون بلا حدود · Unlimited Providers</h3>
      أضف أي عدد من المزوّدين المتوافقين مع OpenAI (سحابي أو محلي عبر Ollama / LM Studio)، مع مزامنة النماذج تلقائياً، والتبديل بينها في أي لحظة، ودعم <code>XML tool fallback</code> للنماذج التي لا تدعم استدعاء الأدوات أصلاً.
    </td>
    <td width="50%" valign="top">
      <h3>🖥️ واجهة عربية أولاً + CLI مشترك</h3>
      تطبيق سطح مكتب بـ Electron وReact وTailwind يدعم <b>العربية (RTL)</b> و<b>الإنجليزية (LTR)</b> بثيم داكن وفاتح، مع معالجة دقيقة للنصوص المختلطة (BiDi) وقاعدة بيانات SQLite واحدة مشتركة (<code>~/.khalid_agent</code>) بين التطبيق وأمر <code>ka</code>.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🔄 مهام قابلة للاستعادة وحارس تكرار</h3>
      كل طلب يُحفظ كمهمة في SQLite مع سجل إجراءات وحدود (خطوات، وقت، تكلفة)، وشروط قبول، وإيقاف مؤقت واستئناف بعد الانقطاع، وحارس لمنع حلقات التكرار اللانهائية (<code>loop-guard</code>) وتضخم التوكنات.
    </td>
    <td width="50%" valign="top">
      <h3>🛡️ صلاحيات دقيقة وتراجع فوري</h3>
      قواعد صلاحيات هرمية (<code>deny &gt; ask &gt; allow</code>) على مستوى الأوامر والمسارات، وموافقات مضمّنة تعرض الـ Diff قبل التعديل، ونقاط استعادة تلقائية للملفات عبر <code>/undo</code> و<code>/rewind</code>، ودعم إنشاء <b>Git worktrees</b>.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🧩 قابلية توسّع كاملة · Extensible</h3>
      دعم كامل لخوادم <b>MCP</b> (stdio وHTTP)، والوكلاء الفرعيين (<b>Sub-agents</b>)، والمهارات المحفوظة (<b>Skills</b> عبر <code>/name</code>)، والخطافات (<b>Hooks</b>)، والبحث في الويب وقراءة الصفحات.
    </td>
    <td width="50%" valign="top">
      <h3>🧠 ذاكرة مشروع وضغط سياق ذكي</h3>
      ذاكرة حقائق على مستوى المشروع أو عامّة، وضغط تلقائي ويدوي للسياق عند الاقتراب من حد النافذة، وتفريع المحادثات (<code>/branch</code> و<code>/fork</code> و<code>/tree</code>)، وتوليد عناوين ذكي، ومرفقات صور وملفات.
    </td>
  </tr>
</table>

---

<a id="quick-start"></a>

## 🚀 التشغيل السريع · Quick Start

> **المتطلبات:** `Node.js >= 22.12` و `pnpm`

```bash
# 1) تثبيت الاعتماديات وبناء الحزم · Install & build
pnpm install
pnpm build

# 2) تشغيل تطبيق سطح المكتب · Launch the desktop app
pnpm desktop

# 3) أو البدء من الطرفية مباشرة · Or start from the CLI
pnpm ka provider add    # إضافة مزوّد بشكل تفاعلي
pnpm ka                 # بدء محادثة في المجلد الحالي
```

<details>
<summary>🧪 <b>التجربة بدون مفتاح API (الخادم المحلي الوهمي) · Try offline with the built-in mock server</b></summary>

```bash
pnpm mock                                                  # terminal 1
pnpm ka provider add --name mock --url http://localhost:4141/v1 --no-key
pnpm ka models default mock/mock-tools
pnpm ka            # then type:  @tool read_file {"path":"README.md"}
```

لاستخدام الأمر `ka` من أي مجلد في الطرفية:

```bash
cd apps/cli && pnpm link --global
```

</details>

---

<a id="desktop"></a>

## 🖥️ تطبيق سطح المكتب · Desktop App

```bash
pnpm desktop          # build and run
pnpm desktop:dev      # with live reload while developing the UI
```

في أول تشغيل يتم تنزيل المكوّنين الأصليين تلقائياً (`Electron` و `better-sqlite3` المبني لـ Electron ABI) داخل `apps/desktop/native` عبر `node apps/desktop/scripts/native.mjs`.

- **واجهة عربية أولاً (RTL) وإنجليزية (LTR):** مع ثيم داكن وفاتح وتلقائي حسب النظام، وضبط ذكي لاتجاه النصوص المختلطة (BiDi) بحيث تبقى الجمل العربية التي تبدأ بأسماء ملفات إنجليزية (مثل `package.json`) بالترتيب الصحيح، وتبقى كتل الأكواد والـ Diffs والأوامر دائماً `LTR`.
- **تنظيم المهام بدون تراكب:** شريط مهام مدمج (`المهام X/Y`) يُغلق تلقائياً عند انتهاء التنفيذ دون تغطية الرسائل، وبطاقات `todo_write` تُطوى تلقائياً عند الاكتمال مع إمكانية فتحها يدوياً، بالإضافة إلى **سجل المهام (Task journal)** لمراقبة الحدود والخطوات واستئناف المهام.
- **مؤشر مجلد العمل الحالي:** شارة مختصرة فوق مربع الإدخال تعرض مسار المشروع الحالي (مع المسار الكامل عند التمرير، وزر نسخ المسار، وزر فتحه مباشرةً في مستكشف ملفات النظام).
- **مشاريع ومحادثات عامة:** قائمة مشاريع مع بحث نصي كامل (FTS5) عبر جميع المحادثات، ووضع **بدون مشروع** يستخدم مجلد عمل مشترك (`general-workspace`)، وإمكانية إنشاء **مشروع جديد** أو **Git worktree** من الشريط الجانبي.
- **تجربة محادثة غنية:** بث مباشر مع Markdown وتلوين أكواد، قسم «يفكّر» قابل للطيّ، موافقات مضمّنة مع عرض Diff، تراجع (`undo` / `rewind`)، تفريع (`branch` / `fork` / `tree`)، مرفقات (زر 📎 أو سحب وإفلات أو لصق `Ctrl+V`)، وقائمة زر أيمن كاملة.

<details>
<summary>📦 <b>بناء مثبّت ويندوز، التحديث التلقائي، وتثبيت أمر <code>ka</code> · Windows Installer, Auto-update & CLI Launcher</b></summary>

### بناء المثبّت · Building the Windows installer

```bash
pnpm build                                   # workspace packages
pnpm --filter @khalid-agent/desktop dist     # → apps/desktop/release/Khalid_Agent-Setup-<version>.exe
pnpm --filter @khalid-agent/desktop dist:dir # → apps/desktop/release/win-unpacked/ (no installer; for testing)
```

- الحزمة الرئيسية تُجمع في ملف واحد (`main`), لذلك لا يحتاج التطبيق المثبّت إلى `node_modules`؛ فقط `resources/native/` و`resources/cli/ka.mjs`.
- المثبّت على مستوى المستخدم (لا يتطلب صلاحيات مدير)، يدعم العربية والإنجليزية، ويحفظ بياناتك ومفاتيحك في `~/.khalid_agent` عند إزالة التثبيت.
- لتوليد الأيقونة من `build/icon-source.jpg` (أو `.png`): `pnpm --filter @khalid-agent/desktop icon`.
- لتوقيع المثبّت (Code Signing)، اضبط `CSC_LINK` و`CSC_KEY_PASSWORD` قبل تشغيل `dist`.

### التحديث التلقائي · Auto-update

لتفعيل قناة تحديثات، ارفع ملفات الإصدار إلى أي مجلد HTTPS وابنِ التطبيق مع `KA_UPDATE_URL`:

```bash
KA_UPDATE_URL=https://downloads.example.com/khalid-agent pnpm --filter @khalid-agent/desktop dist
# then upload release/latest.yml and release/Khalid_Agent-Setup-<version>.exe(.blockmap)
```

يتحقق التطبيق تلقائياً بعد التشغيل ثم كل 6 ساعات، وتظهر الحالة مع زر **إعادة التشغيل للتحديث** في **الإعدادات ← عام**.

### تثبيت أمر `ka` من التطبيق · The `ka` command from the installed app

من **الإعدادات ← عام ← تثبيت أمر ka** يتم إنشاء مشغّل `ka.cmd` داخل `%LOCALAPPDATA%\Microsoft\WindowsApps` يعمل ببيئة التطبيق المدمجة دون الحاجة لتثبيت Node.js، وبنفس قاعدة بيانات المحادثات والمزوّدين.

</details>

---

<a id="cli"></a>

## ⌨️ أوامر الطرفية · CLI Commands

| الأمر · Command | الوصف · Description |
|---|---|
| `ka` / `ka chat [prompt]` | محادثة تفاعلية داخل المجلد الحالي (= المشروع) |
| `ka -p "question"` | إجابة واحدة ثم الخروج (`-p -` يقرأ من stdin، `-a <file>` لإرفاق ملف) |
| `ka -c` / `ka -r <id>` | متابعة آخر محادثة / استئناف محادثة محددة |
| `ka -m provider/model` | اختيار النموذج (مثل `openrouter/deepseek/deepseek-chat`) |
| `ka provider add\|list\|update\|test\|remove\|presets` | إدارة المزوّدين |
| `ka models [provider]` · `sync` · `default` · `title` · `add` · `enable\|disable` | إدارة النماذج والنموذج الافتراضي ونموذج العناوين |
| `ka tasks list\|show\|resume\|pause\|limits\|resolve` | إدارة المهام القابلة للاستعادة وحدودها ومراجعة الإجراءات |
| `ka sessions` · `show` · `tree` · `export` · `search` · `remove` · `stats` | استعراض وبحث وتصدير المحادثات |
| `ka memory` · `add` · `edit` · `rm` | إدارة ذاكرة المشروع والذاكرة العامة |
| `ka permissions` · `add` · `remove` | إدارة قواعد الصلاحيات (`allow` / `ask` / `deny`) |
| `ka mcp` · `skills` · `hooks` · `trust` | إدارة الإضافات والوثوق بإعدادات المستودع |
| `ka web` · `set` · `test` · `off` | إعداد البحث في الإنترنت |
| `ka info` | عرض مسار البيانات والإصدار ومعلومات البيئة |

<details>
<summary>💬 <b>الأوامر داخل المحادثة · In-chat slash commands</b></summary>

`/compact`, `/skills`, `/mcp`, `/hooks`, `/<skill>`, `/attach <file>`, `/mode`, `/undo`, `/rewind`, `/permissions`, `/memory`, `/remember`, `/forget`, `/branch`, `/tree`, `/fork`, `/title`, `/model`, `/models`, `/tools`, `/todos`, `/new`, `/sessions`, `/resume`, `/system`, `/cost`, `/history`, `/help`.

</details>

---

## 🤖 الوكيل والأدوات والمهام · Agent, Tools & Durable Tasks

### الأدوات المدمجة · Built-in Tools

| الأداة · Tool | المستوى · Risk | الوظيفة · Purpose |
|---|---|---|
| `read_file`, `list_dir`, `glob`, `grep` | `read` | قراءة الملفات والبحث فيها مع احترام `.gitignore` |
| `web_fetch`, `web_search` | `read` | قراءة صفحات الويب كـ Markdown والبحث عبر Tavily / Brave / SearXNG |
| `edit_file`, `write_file` | `write` | تعديلات دقيقة مع عرض Diff؛ يُرفض التعديل خارج مجلد المشروع ويجب قراءة الملف قبل تعديله |
| `run_command` | `execute` | تشغيل الأوامر (PowerShell على ويندوز أو `$SHELL`، قابل للتخصيص عبر `KA_SHELL`) مع مهلة وإيقاف شجرة العمليات |
| `start_process`, `inspect_process`, `stop_process` | `execute` / `read` | تشغيل ومراقبة وإيقاف العمليات طويلة الأمد (مثل خوادم التطوير) |
| `verify_command` | `execute` | تشغيل أمر تحقق وتسجيل نتيجته في سجل المهمة مقابل شرط قبول محدد |
| `todo_write` | `read` | إدارة قائمة مهام الوكيل وحفظها عند استئناف الجلسة |
| `memory_save`, `memory_forget` | `write` | حفظ أو حذف حقائق المشروع (مع موافقة المستخدم ورفض أي أسرار/مفاتيح) |
| `agent`, `use_skill` | `read` / `write` | تفويض المهام لوكلاء فرعيين وتحميل المهارات المحفوظة |

**أوضاع التشغيل (`--mode` أو `/mode`):**
- **`ask`** *(الافتراضي)*: أدوات القراءة تعمل مباشرة، وأي تعديل أو أمر يعرض Diff/تفاصيل ويطلب موافقتك (أو ملاحظة تُرسل للنموذج).
- **`auto`**: ينفّذ الأدوات دون سؤال (مع بقاء قواعد `deny` و`ask` سارية دائماً).
- **`plan`**: قراءة فقط لتحليل المشروع واقتراح خطة (الافتراضي مع `ka -p`).
- **`--no-tools`**: محادثة نصية فقط بدون أدوات ملفات أو طرفية.

<a id="tasks"></a>

### 🔁 المهام القابلة للاستعادة · Durable Tasks

كل طلب محادثة رئيسي يُنشئ مهمة في SQLite تحفظ الهدف، شروط القبول الاختيارية، الخطوات، الحدود (الخطوات / الوقت / التكلفة)، وسجل الإجراءات (**Action Journal**). يمكنك مراقبتها من **سجل المهام (Task journal)** في سطح المكتب أو عبر `ka tasks`.

<details>
<summary>📋 <b>تفاصيل الاستعادة، الحدود، العمليات المُدارة والتحقق · Recovery, Limits, Processes & Verification Details</b></summary>

- **ملكية التنفيذ والاستعادة:** يعمل طلب واحد على المهمة عبر سطح المكتب والطرفية في نفس الوقت. عند الإغلاق أو الانقطاع تتاح المهمة للاستئناف الصريح، وتُستعاد نتائج الإجراءات المكتملة من السجل؛ أما الإجراء ذو الأثر الجانبي غير المحسوم فيتطلب مراجعتك (`ka tasks resolve` أو من الواجهة) قبل الاستئناف.
- **حماية الإعادة والتكرار:** إذا طلب النموذج نفس الأثر الجانبي المكتمل سابقاً بعد الاستئناف يتطلب موافقة جديدة حتى في وضع `auto`. كما يمنع `loop-guard` حلقات التكرار اللانهائية واستنزاف التوكنات.
- **الحدود:** تُحتسب استدعاءات النموذج والوقت الفعلي عبر الوكيل الرئيسي والوكلاء الفرعيين والضغط. سقف التكلفة الاختياري يعتمد على الأسعار المسجلة والاستهلاك المبلّغ (وليس سقف فوترة مضموناً لدى المزوّد)، ويُعطّل توليد العناوين التلقائي للمهام المقيّدة بتكلفة.
- **العمليات المُدارة و`verify_command`:** تتيح `start_process` / `inspect_process` / `stop_process` تشغيل أوامر غير تفاعلية طويلة الأمد مع إيقافها عند الإغلاق الطبيعي. وتوثّق `verify_command` حالة الفحص مقابل كل شرط قبول وتضع علامة `stale` تلقائياً إذا تلاه إجراء تعديل.
- **فروع العمل (`Git worktrees`):** يتيح الشريط الجانبي إنشاء Git worktree مستقل من الـ `HEAD` المُلتزم به دون نسخ الملفات غير الملتزم بها أو الدمج/الحذف التلقائي.

</details>

---

<a id="security"></a>

## 🛡️ الصلاحيات والأمان والتراجع · Security, Permissions & Undo

تُطبّق القواعد قبل وضع التشغيل بالترتيب: **`deny > ask > allow > mode default`**، وتسري قواعد `deny` و`ask` حتى في وضع `auto`.

```bash
ka permissions add allow "run_command(npm test*)"      # هذا المشروع
ka permissions add ask   "run_command(git push*)"
ka permissions add deny  "read(**/.env*)" --global     # كل المشاريع
ka permissions                                         # عرض جميع القواعد السارية
```

| النمط · Rule | يطابق · Matches |
|---|---|
| `run_command(npm test*)` | الأوامر (`*` يطابق أي نص) |
| `edit_file(src/**)` | أداة على مسارات (Globs نسبة لجذر المشروع) |
| `write(docs/**)` · `read(...)` · `execute` | مجموعات: `write` = تعديل/كتابة، `execute` = تشغيل أوامر |
| `*` | جميع الأدوات |

- **نقاط الاستعادة والتراجع (`/undo` و `/rewind`):** قبل تعديل أي ملف للمرة الأولى في الدور، تُحفظ نسخته الأصلية في قاعدة البيانات (مع تسجيل الملفات المنشأة) لإرجاع الملفات أو المحادثة أو كليهما. *(تغييرات أوامر الطرفية لا تُتتبّع — استخدم Git لها).*
- **المفاتيح والبيانات:** يُنصح باستخدام `--key-env VAR` لقراءة المفتاح من متغير بيئة، أو يُحفظ المفتاح مشفّراً بـ **AES-256-GCM** محلياً داخل `~/.khalid_agent` (قابل للتغيير عبر `KHALID_AGENT_HOME`).
- **تعليمات المشروع:** إذا وُجد ملف `KHALID.md` أو `AGENTS.md` في مجلد المشروع يُضاف تلقائياً إلى موجه النظام.

<details>
<summary>🔒 <b>تفاصيل الحماية وموثوقية المزوّدين · Security Hardening & Provider Reliability</b></summary>

- سلسلة الأوامر (مثل `npm test && rm -rf x`) لا يُسمح بها إلا إذا طابق **كل** جزء منها قاعدة سماح؛ ولا يُسمح تلقائياً بـ `$(…)` أو الـ backticks أو إعادة التوجيه أو كتل السكربتات.
- عمليات البحث وسرد المجلدات تتحقق من القواعد قبل قراءة الملفات أو إظهارها، وتفحص الروابط الرمزية (symlinks/junctions)، وتمنع أدوات التعديل المدمجة أي مسار خارج المشروع.
- تتطلب استجابات المزوّدين علامة اكتمال صريحة؛ وتفشل الردود المبتورة دون تنفيذ استدعاءات أدوات جزئية. كما تدعم مهلة خمول (`idleTimeoutMs`) وحفظ حقول الاستمرار (`reasoning_details` و`reasoning_content` و`extra_content`) وإرسالها فقط لنفس المزوّد والنموذج الأصلي.

</details>

---

<a id="extensions"></a>

## 🧩 الذاكرة والسياق والإضافات · Memory, Compaction & Extensions

- **ذاكرة المشروع (`Memory`):** حقائق قصيرة (تفضيلات، أوامر بناء، قرارات) تُضاف لموجه النظام في كل محادثة جديدة، تُدار عبر `ka memory` أو `/remember` و`/forget` أو تبويب الذاكرة في الإعدادات.
- **ضغط السياق (`Context Compaction`):** عند الاقتراب من ~80% من نافذة السياق (أو عند تجاوز الحد لدى المزوّد) تُلخّص الرسائل الأقدم تلقائياً مع الحفاظ على السجل الكامل، أو يدوياً عبر `/compact` وزر «ضغط السياق».
- **خوادم MCP:** دعم `stdio` و`HTTP` (تظهر الأدوات بصيغة `mcp__<server>__<tool>`):
  ```bash
  ka mcp add files -- npx -y @modelcontextprotocol/server-filesystem .
  ka mcp add docs --url https://example.com/mcp -H "Authorization: Bearer …" --global
  ```
- **الوكلاء الفرعيون (`Sub-agents`):** تفويض مهام مستقلة بسياق نظيف (وكلاء بحث للقراءة فقط بالتوازي، أو وكلاء عامّون مع موافقة للتعديلات).
- **المهارات (`Skills`):** ملفات Markdown في `~/.khalid_agent/skills/<name>/SKILL.md` أو `.khalid/skills/<name>.md` تُستدعى عبر `/<name>` أو `use_skill` (أنشئها بـ `ka skills new <name>`).
- **الخطافات (`Hooks`):** تشغيل أوامرك تلقائياً عند أحداث `PreToolUse` و`PostToolUse` و`UserPromptSubmit` و`Stop` (مثلاً: `ka hooks add PostToolUse "npx eslint $KA_FILE" --matcher "edit_file|write_file"`).
- **البحث في الويب (`Web Access`):** قراءة أي صفحة عبر `web_fetch` دون إعداد، والبحث عبر **Tavily** أو **Brave Search** أو **SearXNG** من الإعدادات أو `ka web set`.
- **إعدادات المستودع المشتركة (`.khalid/settings.json`):** تبقى خوادم MCP والخطافات القادمة من المستودع غير مفعّلة حتى تثق بها صراحةً عبر `ka trust` أو تبويب الإضافات، ويرتبط الوثوق ببصمة الإعدادات الدقيقة.

---

<a id="architecture"></a>

## 🏗️ البنية المعمارية · Architecture

```mermaid
flowchart TB
  Desktop["apps/desktop — Electron + React + Tailwind (AR RTL / EN LTR)"] --> Core
  CLI["apps/cli — ka Terminal App"] --> Core
  Core["packages/core — Agent Loop · Durable Tasks · Loop Guard · Approvals · Compaction · MCP · Sub-agents"]
  Core --> Providers["packages/providers — OpenAI-Compatible SSE · Retries · Continuation"]
  Core --> Tools["packages/tools — FS · Search · Shell · Processes · Todos · Web"]
  Core --> Storage["packages/storage — SQLite (WAL + FTS5) · Tasks · Secrets (AES-256-GCM)"]
  Core --> Shared["packages/shared — Shared Types & Contracts"]
```

```text
packages/
  shared/     types: OpenAI-compatible messages, stream events, providers, sessions, tasks
  providers/  OpenAI-compatible client: SSE streaming, retries, continuation, model discovery
  storage/    SQLite (WAL + FTS5): providers, models, projects, sessions, messages, tasks, secrets
  tools/      built-in tools: files, search, shell, managed processes, todos, web (+ validation)
  core/       KhalidAgent: ProviderService, Conversation, TaskService, LoopGuard, MCP, Hooks, Worktrees
apps/
  cli/        `ka` terminal app
  desktop/    Electron + React + Tailwind: main (IPC) · preload (typed bridge) · renderer (UI)
scripts/
  mock-openai.mjs   offline OpenAI-compatible server for tests and development
```

### أوامر التطوير · Development

```bash
pnpm build              # tsc -b (project references)
pnpm dev                # watch mode
pnpm test               # vitest (uses the mock server; no network needed)
pnpm desktop:typecheck  # typecheck desktop main + preload + renderer
```

---

<a id="roadmap"></a>

## 🗺️ خارطة الطريق · Roadmap

- [x] **Phase 0** — monorepo, shared types, SQLite storage
- [x] **Phase 1** — unlimited OpenAI-compatible providers, streaming, model discovery, persisted sessions, CLI
- [x] **Phase 2** — agent loop + tools (read/write/edit files, search, shell, todos), ask/auto/plan modes, XML tool-call fallback
- [x] **Phase 3** — permission rules (allow/ask/deny, per command and path, session/project/shared/global), checkpoints, `/undo` and `/rewind`
- [x] **Phase 4** — project & global memory (agent tools + `ka memory`), `/branch` and `/tree`, LLM-generated titles
- [x] **Phase 5** — desktop app (Electron + React, Arabic RTL, inline approvals, diffs, undo/branch, settings)
- [x] **Additions** — attachments (images + files), web search/fetch, new project, chat management, right-click menu
- [x] **Phase 6** — context compaction, MCP client (stdio + HTTP), sub-agents, skills, hooks, trust for shared project settings
- [x] **Phase 7** — Windows installer (bundled, per-user NSIS, AR/EN), auto-update channel, `ka` command from the app, docs
- [x] **v0.2.5** — durable recoverable tasks & Task journal (desktop + `ka tasks`), loop guard & context/provider hardening, managed processes (`start_process`/`inspect_process`/`stop_process`), `verify_command`, Git worktrees, and desktop UI/UX polish (mixed BiDi RTL/LTR Markdown, auto-collapsing `todo_write` & docked tasks bar, working directory indicator with copy & open-in-explorer)
- [ ] **Next** — embedded terminal panel, file tree, macOS/Linux builds

---

<div align="center">
  <sub>Built for local-first Arabic & English AI coding workflows · <b>Khalid_Agent</b> · Licensed under <a href="LICENSE">MIT</a></sub>
</div>
