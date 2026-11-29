# التقرير الهندسي والتشخيصي الشامل لمعمارية `Khalid_Agent`
**تحليل أسباب حلقة التكرار اللانهائية (Loop Trap) وتضخم التوكنات (~11 مليون توكن) مع المعمارية المقترحة وخطة الإصلاح**

---

- **المشروع:** `Khalid_Agent`
- **تاريخ الفحص:** 2 نوفمبر 2026
- **نطاق المراجعة:** هندسة دورة الوكيل (Agent Loop)، إدارة السياق (Context Management)، تنفيذ واستدعاء الأدوات (Tool Execution)، مراقبة الأخطاء وإعادة المحاولة (Retry & Loop Guard)، تكامل المهارات (Skills Integration).
- **الهدف:** توثيق التشخيص الجذري وتقديم التصميم الهندسي الكامل لمنع التكرار وضبط استهلاك التوكنات دون تعديل أي ملف في الكود حتى اعتماد الخطة.

---

## 1. Executive Diagnosis (التشخيص التنفيذي)

المشكلة **ليست في كفاءة النموذج اللغوي (LLM)**، بل في **غياب طبقة التحكّم الإدراكي (Cognitive Control & Loop Governance)** و**خلل هيكلي في إدارة دورة حياة السياق (Context Lifecycle Management)** داخل حزم النواة: [`@khalid-agent/core`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts) و [`@khalid-agent/tools`](file:///D:/Khalid_Agent/packages/tools/src/index.ts).

أظهر التشخيص البرمجي الدقيق وجود **سبع فجوات معمارية قاتلة** تؤدي بالضرورة إلى دخول أي نموذج (مهما بلغت كفاءته) في دوامة استنزاف (Death Spiral) عند الانتقال من مرحلة كتابة الكود إلى مرحلة الاختبار والتصحيح:

1. **حلقة تنفيذ عمياء (`Blind for(;;)` Loop):** الدالة [`Conversation.send()`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts#L616-L751) تعمل بآلية حتمية بسيطة: طالما أرجع النموذج استدعاء أداة (`tool_calls`) ولم يتجاوز سقف `maxSteps = 50`، تُنفّذ الأداة وتُعاد النتيجة فورًا دون أي تقييم لحدوث تقدم فعلي (Progress Check)، وبلا احتساب للأخطاء المتتالية، وبلا كشف لتكرار نفس الاستدعاء.
2. **وهم اكتشاف التكرار (`repeatedEffect` غير مفعّل أثناء التشغيل المباشر):** الدالة [`TaskExecution.repeatedEffect()`](file:///D:/Khalid_Agent/packages/core/src/tasks.ts#L94-L98) لا تبحث إلا في مجموعة `this.previousActions`، والتي تُملأ **فقط عند استئناف جلسة بعد انهيارها (`resuming = true`)** ([`tasks.ts:43`](file:///D:/Khalid_Agent/packages/core/src/tasks.ts#L43)) وتقتصر على العمليات الناجحة فقط. أثناء الدورة الحية العادية، تكون هذه المجموعة فارغة تمامًا، مما يجعل النظام عاجزًا عن كشف أي تكرار لأداة فاشلة أو أداة قراءة حتى لو تكررت 50 مرة.
3. **مصيدة قائمة المهام وقفل الإنهاء القسري (`Todo Completion Trap`):** النظام يحقن المهام غير المكتملة في كل خطوة عبر [`todoPromptSection()`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts#L207-L213) مع تعليمات قاطعة: *"never say the work is finished while steps are still open"*، وإذا حاول النموذج التوقف لشرح مشكلة بيئية في الاختبارات، يعترضه النظام عبر [`openTasksReminder()`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts#L720-L726) ويجبره على الاستمرار في الدوران.
4. **الانفجار التربيعي للتوكنات وإعادة إرسال التفكير (`Reasoning Accumulation`):** في كل خطوة، يعيد [`buildMessages()`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts#L350-L399) إرسال كامل تاريخ المحادثة دون تقليم، بما في ذلك مخرجات الأدوات القديمة (حتى 60,000 حرف للقراءة و30,000 حرف لأوامر الصدفة). كما تقوم الدالة [`toWireMessage()`](file:///D:/Khalid_Agent/packages/providers/src/client.ts#L223-L227) بإعادة حقن سلاسل التفكير القديمة (`reasoning_content` و `reasoning_details`) في كل رسالة سابقة، مما يضاعف حجم كل خطوة.
5. **تعطّل آلية الضغط (`Auto-Compaction Failure Lock`):** عند فشل طلب التلخيص مرة واحدة—وهو أمر معتاد لأن ميزانية التلخيص محددة بـ 4000 توكن وتُستهلك أحيانًا في التفكير أو تفشل في شروط [`isUsableSummary()`](file:///D:/Khalid_Agent/packages/core/src/context.ts#L152-L157)—يضبط النظام المتغير `compactionFailed = true` ([`conversation.ts:638`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts#L638)) **ويوقف محاولات الضغط التلقائي نهائيًا لبقية الـ 50 خطوة**.
6. **تلوث حالة الملفات في السياق (`Stale File State` → `identical old_string/new_string`):** عند نجاح [`editFileTool`](file:///D:/Khalid_Agent/packages/tools/src/fs-tools.ts#L161-L201)، تُرجع الأداة ملخصًا مختصرًا للغاية لا يتضمن محتوى الأسطر المحيطة بعد التعديل. مع تراكم مخرجات الاختبارات، يفقد النموذج الرؤية الدقيقة لحالة الملف الحالية، فيكرر إرسال نفس التعديل أو يحاول تعديل نص مطابق للنتيجة السابقة فيصطدم بخطأ `old_string and new_string are identical`.
7. **انفصال مسار العمل (`cwd`) ومشاكل PowerShell 5.1:** الأداة [`runCommandTool`](file:///D:/Khalid_Agent/packages/tools/src/shell.ts#L151-L182) لا تدعم تمرير مسار مجلد فرعي، بل تنفذ دائمًا في `general-workspace` بينما أنشأ الوكيل التطبيق داخل مجلد فرعي `tasks-app`. كما أن غلاف الأوامر في [`shell.ts:40-41`](file:///D:/Khalid_Agent/packages/tools/src/shell.ts#L40-L41) يختبر `$LASTEXITCODE` دون تصفيره، مما يتسبب في إرجاع حالات فشل مضللة أو تعليق أوامر سطح المكتب التي تنتظر إدخالاً تفاعليًا حتى نفاد المهلة (120 ثانية).

---

## 2. Agent Loop Map (خريطة دورة التنفيذ الحالية)

```mermaid
flowchart TD
    A["User Request (Desktop store.ts / CLI chat.ts)"] --> B["Conversation.send() (conversation.ts:560)"]
    B --> C{"depth === 0 && task !== false?"}
    C -- "Yes" --> D["TaskService.run() -> execute() (tasks.ts:177, 231)"]
    D --> E["Claim Task in SQLite + Start Heartbeat + Timeout Timer"]
    E --> F["Conversation.send(..., task: false, execution)"]
    C -- "No" --> F
    F --> G["loadSkills() + assembleTools() + runHooks('UserPromptSubmit')"]
    G --> H["Save UserMessage to SQLite (messages.append)"]
    H --> I["Start Loop: for (;;) (conversation.ts:616)"]
    I --> J{"steps >= maxSteps (50)?"}
    J -- "Yes" --> Z1["finishReason = 'max_steps' -> break"]
    J -- "No" --> K["steps++ ; buildMessages() (System + ALL visible history)"]
    K --> L{"autoCompact && !compactionFailed && estimateRequest > trigger?"}
    L -- "Yes" --> M["compact() (maxTokens: 4000)"]
    M -- "Throws / Invalid Summary" --> N["compactionFailed = true (Disables compact for rest of turn!)"]
    M -- "Success" --> O["Rebuild messages with Summary"]
    L -- "No" --> P["execution.beforeModel() (checks modelCalls & cost)"]
    N --> P
    O --> P
    P --> Q["client.streamChat() -> MessageAccumulator"]
    Q --> R["Save AssistantMessage + Add tokens to Session in SQLite"]
    R --> S{"calls.length === 0?"}
    S -- "Yes" --> T{"Has open todos && !reminder && steps < maxSteps?"}
    T -- "Yes" --> U["Inject openTasksReminder -> continue loop"]
    T -- "No" --> Z2["Normal Stop -> break"]
    S -- "No (Has tool_calls)" --> V["Execute Tools (runTool -> PreToolUse -> tool.run -> PostToolUse)"]
    V --> W["Append raw ToolResult to SQLite messages (up to 60k chars each)"]
    W --> I
```

### آليات الانتقال واتخاذ القرار:
- **الانتقال بين الخطوات:** يحدث داخل حلقة `for (;;)` في [`Conversation.send()`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts#L616). في كل دورة يُعاد بناء الرسائل، يُطلب رد النموذج، وتُنفذ الأدوات، وتُخزن النتائج، ثم تعود الحلقة للبداية.
- **قرار الاستمرار:** إذا كان هناك استدعاء أداة واحد على الأقل، يستمر التنفيذ دائمًا. وإذا لم تكن هناك أدوات ولكن قائمة المهام (`todos`) تحتوي على أي بند لم يكتمل، يُجبر النموذج على الاستمرار عبر تذكير آلي [`openTasksReminder()`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts#L215-L223).
- **معرفة انتهاء المهمة:** يتوقف الوكيل فقط إذا أرجع ردًا خاليًا تمامًا من استدعاءات الأدوات، وكانت جميع بنود `todos` مكتملة، أو إذا بلغ الحد الأقصى للخطوات (`maxSteps`).
- **حدود التكرار:** لا توجد حدود منطقية للتكرار على الإطلاق؛ الحد الوحيد المطبق هو السقف العددي الصلب `DEFAULT_MAX_STEPS = 50`.

---

## 3. Token Explosion Analysis (تحليل تضخم التوكنات)

سجلت التجربة استهلاك **`10,988,916` توكن** لمهمة برمجية متوسطة الحجم. يوضح التحليل الحسابي والبرمجي التالي كيف حدث هذا الانفجار:

### أ. المعادلة الرياضية للتراكم التربيعي
في كل خطوة $k$ من أصل $N=100$ خطوة، يُعاد إرسال تاريخ المحادثة التراكمي كاملاً، ويُحسب إجمالي التوكنات المستهلكة كالتالي:

$$\text{TotalPromptTokens} = \sum_{k=1}^{N} \left( S_k + T_{\text{defs}} + \sum_{j=1}^{k-1} \left( M_{\text{assistant}, j} + R_{\text{reasoning}, j} + O_{\text{tool}, j} \right) \right)$$

عندما يتراوح حجم السياق الفعّال بين 80,000 و140,000 توكن في النصف الثاني من الجلسة (بمتوسط 109,889 توكن في الخطوة الواحدة)، فإن:
$$100 \times 109,889 \approx 10,988,916 \text{ tokens}$$

### ب. مصادر التضخم المتكررة داخل السياق

| المكون المتكرر | المسار البرمجي المسؤول | حجم التضخم لكل خطوة | سبب التكرار المستمر |
| :--- | :--- | :--- | :--- |
| **سلاسل التفكير التاريخية (`reasoning_content`)** | [`client.ts:223-227`](file:///D:/Khalid_Agent/packages/providers/src/client.ts#L223-L227)<br>[`client.ts:257`](file:///D:/Khalid_Agent/packages/providers/src/client.ts#L257) | 1,000 - 4,000 توكن لكل خطوة سابقة | تُنسخ داخل `providerState.fields` ويُعاد إرسالها لجميع الرسائل السابقة عبر `toWireMessage()`. |
| **مخرجات الاختبارات الكاملة (`run_command`)** | [`shell.ts:7-8, 51-74`](file:///D:/Khalid_Agent/packages/tools/src/shell.ts#L51-L74)<br>[`conversation.ts:735`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts#L735) | حتى 30,000 حرف (~8,000 توكن) لكل استدعاء | تُخزن مخرجات كل تشغيل اختبار في جدول الرسائل دون تقليم الأوامر السابقة، وتُعاد كلها في كل خطوة تالية. |
| **قراءات الملفات المتكررة (`read_file`)** | [`fs-tools.ts:11, 82-93`](file:///D:/Khalid_Agent/packages/tools/src/fs-tools.ts#L82-L93) | حتى 60,000 حرف (~15,000 توكن) لكل قراءة | كل قراءة لملف تبقى بالكامل في السياق، حتى لو قُرئ نفس الملف 10 مرات بعد كل تعديل. |
| **معاملات التعديل والكتابة الضخمة** | [`conversation.ts:702`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts#L702)<br>[`client.ts:225`](file:///D:/Khalid_Agent/packages/providers/src/client.ts#L225) | 10,000 - 40,000 توكن | يُعاد إرسال كود الملفات الكامل الموجود داخل معاملات `write_file` و `edit_file` في رسائل المساعد السابقة. |
| **مخرجات العمليات (`inspect_process`)** | [`processes.ts:11, 58-64`](file:///D:/Khalid_Agent/packages/tools/src/processes.ts#L58-L64) | حتى 50,000 حرف لكل استدعاء | تُعاد مخرجات العملية بالكامل بدلاً من إرسال السطور الجديدة فقط. |
| **نصوص المهارات الكاملة (`use_skill`)** | [`skills.ts:83-104`](file:///D:/Khalid_Agent/packages/core/src/skills.ts#L83-L104)<br>[`conversation.ts:371`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts#L371) | مئات الأسطر لكل مهارة محملة | نصوص المهارات المستدعاة تبقى كرسائل أدوات دائمة تتكرر في كل خطوة تالية. |

### ج. أسباب فشل نظام الضغط التلقائي (`Auto-Compaction`)
1. **تأخر نقطة التفعيل:** تحسب العتبة عبر `trigger = (window - reserve) * 0.8`. مع النماذج المعلنة بنوافذ سياق كبيرة (128k أو أكثر)، لا يبدأ التلخيص إلا بعد تجاوز 90,000 - 100,000 توكن.
2. **قصور تقدير التوكنات:** المعادلة في [`estimateTokens()`](file:///D:/Khalid_Agent/packages/core/src/context.ts#L21-L29) تقسم حروف ASCII على 4، في حين أن ملفات الكود وJSON وStack Traces تستهلك توكنًا لكل 2.2 - 2.8 حرف، مما يجعل النظام يقلل من حجم السياق الفعلي بنسبة تصل إلى 40%.
3. **قفل الفشل الدائم:** في [`conversation.ts:631-640`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts#L631-L640)، إذا فشل طلب التلخيص لأي سبب، يتم ضبط `compactionFailed = true`، فيتوقف النظام تمامًا عن محاولة التلخيص لما تبقى من خطوات الجلسة.

---

## 4. Loop Root Causes (ترتيب الأسباب الجذرية حسب الخطورة)

### المرتبة 1 (P0 - حرج للغاية): غياب كشف التكرار وانعدام التقدم (No Loop Guard)
حلقة التنفيذ في [`Conversation.send()`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts#L616) لا تمتلك أي ذاكرة تشغيلية قصيرة المدى لكشف ما إذا كان الاستدعاء مكررًا، أو الخطأ مكررًا، أو ما إذا كان أمر الاختبار يُعاد تشغيله دون إجراء أي تعديل على الملفات بين التشغيلين.

### المرتبة 2 (P0 - حرج للغاية): عطل منطق `repeatedEffect` في الجلسات الحية
الدالة [`TaskExecution.repeatedEffect()`](file:///D:/Khalid_Agent/packages/core/src/tasks.ts#L94-L98) لا تفحص سوى مصفوفة `previousActions` التي تُهيأ فقط عند استئناف جلسة بعد انهيار (`resuming = true`). في الجلسة العادية، تكون هذه المصفوفة فارغة تمامًا، وتتجاهل أصلًا العمليات الفاشلة وأدوات القراءة، مما سمح بتكرار نفس الأوامر الفاشلة عشرات المرات دون اعتراض.

### المرتبة 3 (P0 - حرج للغاية): مصيدة `todo_write` وتعارض شروط التوقف
التعليمات في [`prompt.ts:44`](file:///D:/Khalid_Agent/packages/core/src/prompt.ts#L44) و [`conversation.ts:211`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts#L211) تحظر إعلان انتهاء العمل طالما بقيت مهام مفتوحة، ولا توفر حالة بديلة مثل `blocked` أو `skipped`. عندما تفشل بيئة الاختبار (مثلاً لصعوبة تشغيل واجهة رسومية تفاعلية)، يقع النموذج في تناقض: لا يستطيع تعليم المهمة كمكتملة، ولا يستطيع التوقف، فيدخل في حلقة تعديل واختبار وهمية.

### المرتبة 4 (P1 - مرتفع): تلوث حالة الملفات ومخرجات `edit_file` الصامتة
عند نجاح [`editFileTool`](file:///D:/Khalid_Agent/packages/tools/src/fs-tools.ts#L196-L199)، تُرجع الأداة سطرًا وصفيًا موجزًا فقط دون إظهار حالة الأسطر المحيطة بعد التعديل. يفقد النموذج بعد عدة خطوات صورة الملف المحدثة، فيحاول تطبيق نفس التعديل الذي تم بالفعل ويصطدم بخطأ تطابق النصين. كما أن `writeFileTool` لا تفحص ما إذا كان المحتوى الجديد مطابقًا للمحتوى الحالي.

### المرتبة 5 (P1 - مرتفع): غياب مرحلة إعادة التخطيط الإلزامية (No Forced Replan)
تُعامل جميع أخطاء الأدوات كنصوص عادية في رسائل الأدوات. عند تكرار الفشل 3 أو 4 مرات، لا يتدخل النظام لتجميد أدوات التنفيذ وإلزام النموذج بتحليل السبب الجذري وتغيير الاستراتيجية قبل السماح له بالمتابعة.

### المرتبة 6 (P1 - مرتفع): قيود ومشاكل بيئة تشغيل الأوامر على Windows
1. ثبات مسار العمل على `general-workspace` في أدوات الأوامر دون دعم تحديد مجلد فرعي.
2. خلل فحص `$LASTEXITCODE` في غلاف PowerShell 5.1 ([`shell.ts:40-41`](file:///D:/Khalid_Agent/packages/tools/src/shell.ts#L40-L41)).
3. محاولة تشغيل أوامر غير مناسبة للبيئة الصامتة غير التفاعلية مما يؤدي إلى تعليقها حتى انتهاء المهلة (Timeout).

### المرتبة 7 (P2 - متوسط): استئناف المهام يعيد ضخ نفس السياق الملوث
عند استئناف المهمة بعد بلوغ الـ 50 خطوة الأولى، قامت الدالة [`TaskService.resume()`](file:///D:/Khalid_Agent/packages/core/src/tasks.ts#L204-L211) بضخ رسالة استئناف فوق نفس التاريخ الضخم والمتخم بمخرجات الفشل، دون تلخيص التاريخ أو توجيه النموذج لتجاوز العوائق السابقة.

---

## 5. Evidence (جدول الأدلة البرمجية المباشرة)

| المشكلة | الملف والمسار | الأسطر | الدليل من الكود |
| :--- | :--- | :--- | :--- |
| **حلقة الوكيل بلا سقف منطقي** | [`packages/core/src/conversation.ts`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts) | L616-L750 | `for (;;) { if (steps >= maxSteps) { finishReason = 'max_steps'; break; } ... }` وتستمر الدورة طالما وُجدت استدعاءات أدوات دون أي كشف للتكرار. |
| **إعادة إرسال التفكير القديم** | [`packages/providers/src/client.ts`](file:///D:/Khalid_Agent/packages/providers/src/client.ts) | L223-L227<br>L294-L296 | دمج `...fields` المحتوية على `reasoning_content` و `reasoning_details` في كل رسالة تاريخية عبر `toWireMessage()`. |
| **تعطل الضغط التلقائي للأبد** | [`packages/core/src/conversation.ts`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts) | L638 | `compactionFailed = true;` تعطل كتلة `if (options.autoCompact !== false && !compactionFailed ...)` لبقية الدورة بالكامل. |
| **عدم تفعيل `repeatedEffect`** | [`packages/core/src/tasks.ts`](file:///D:/Khalid_Agent/packages/core/src/tasks.ts) | L43<br>L94-L98 | `this.previousActions = new Set(resuming ? ... : []);` فارغة أثناء التشغيل الحي وتقتصر على العمليات الناجحة فقط. |
| **مصيدة قائمة المهام** | [`packages/core/src/conversation.ts`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts)<br>[`packages/tools/src/todo.ts`](file:///D:/Khalid_Agent/packages/tools/src/todo.ts) | L211, L721<br>L18 | حصر حالات المهام في `['pending', 'in_progress', 'completed']` وحقن `openTasksReminder` لمنع التوقف عند بقاء مهام مفتوحة. |
| **خطأ التعديل المتطابق** | [`packages/tools/src/fs-tools.ts`](file:///D:/Khalid_Agent/packages/tools/src/fs-tools.ts) | L143 | رمي `ToolError('old_string and new_string are identical — nothing to change.')` لغياب إرجاع حالة الأسطر المحيطة بعد التعديل. |
| **تراكم مخرجات الأدوات** | [`packages/tools/src/fs-tools.ts`](file:///D:/Khalid_Agent/packages/tools/src/fs-tools.ts)<br>[`packages/tools/src/shell.ts`](file:///D:/Khalid_Agent/packages/tools/src/shell.ts) | L11 (60k chars)<br>L7-L8 (30k chars) | حفظ المخرجات الخام بالكامل في قاعدة البيانات وإعادة إرسالها دون تقليم السجلات القديمة. |
| **غياب معامل `cwd` في الأوامر** | [`packages/tools/src/shell.ts`](file:///D:/Khalid_Agent/packages/tools/src/shell.ts) | L158-L172 | تنفيذ الأوامر دائمًا في `ctx.cwd` دون إتاحة مسار مجلد فرعي داخل المشروع. |

---

## 6. Proposed Architecture Fix (التصميم المعماري المقترح)

الهدف هو تحويل حلقة التنفيذ من **حلقة تمرير ساذجة للرسائل (Stateless Relay Loop)** إلى **حلقة تحكّم إدراكي ومراقبة تقدم (State-Tracked Cognitive Controller)**:

```mermaid
flowchart TD
    Start["Step Start (TurnController)"] --> PreCheck["1. Check Budgets (Step, Token, Test, Consecutive Failures)"]
    PreCheck -- "Exceeded" --> Escalate["Graceful Termination / Escalate to User"]
    PreCheck -- "OK" --> Prune["2. Context Optimizer (Prune stale reads/test logs, strip old reasoning)"]
    Prune --> InjectState["3. Inject Ephemeral State (Failure Ledger, Replan Directive if needed)"]
    InjectState --> CallLLM["4. Call Model (streamChat)"]
    CallLLM --> ParseCalls["5. Extract Tool Calls"]
    ParseCalls -- "No Tool Calls" --> CheckTodos["Check Todos (Allow 'blocked' status)"]
    CheckTodos --> Done["Complete Turn"]
    ParseCalls -- "Has Tool Calls" --> Guard["6. LoopGuard Pre-Execution Intercept"]
    Guard -- "Identical Call / No File Mutation" --> SyntheticBlock["Return Fast Synthetic Error (Do NOT run shell/edit)"]
    Guard -- "Valid Action" --> ExecTool["7. Execute Tool + Compute State Delta (File Hashes)"]
    ExecTool --> UpdateTracker["8. Update Progress & Retry Tracker"]
    UpdateTracker --> Start
    SyntheticBlock --> UpdateTracker
```

---

## 7. Loop Guard Design (تصميم نظام الحماية من الحلقات)

### أ. هيكل بيانات تتبع الحالة التشغيلية (`LoopGuardState`)
```typescript
interface LoopGuardState {
  /** عدّاد مراجعات مساحة العمل: يزداد فقط عند تعديل حقيقي لأي ملف على القرص */
  workspaceRevision: number;
  /** سجل بصمات الأوامر وآخر مراجعة نُفّذت عندها */
  commandRunLedger: Map<string, { revision: number; errorFp: string; isError: boolean }>;
  /** سجل بصمات استدعاءات الأدوات لكشف التكرار والتأرجح (Oscillation A->B->A->B) */
  recentActionFingerprints: string[];
  /** عدّاد تكرار نفس بصمة الخطأ */
  errorCounts: Map<string, number>;
  /** عدّاد الخطوات المتتالية التي لم تحقق أي تقدم حقيقي */
  consecutiveNoProgressSteps: number;
  /** عدّاد أخطاء الأدوات المتتالية */
  consecutiveToolErrors: number;
  /** عدد مرات تشغيل أوامر الاختبار في الجلسة */
  testRunsCount: number;
  /** إجمالي التوكنات المستهلكة في الجلسة الحالية */
  turnPromptTokens: number;
  /** حالة إجبار إعادة التخطيط */
  replanForced: boolean;
}
```

### ب. قواعد كشف الحلقات والتصرف الآلي
1. **كشف تكرار نفس الأداة:** قبل تنفيذ الأداة، تُحسب بصمة الاستدعاء `actionFp = "${toolName}:${stableJson(input)}"`. إذا تطابق الاستدعاء مع استدعاء فاشل سابق ولم يتغير `workspaceRevision`، يُمنع التنفيذ فورًا وتُرجع رسالة نظام اصطناعية:
   `"[LoopGuard] Blocked: You already ran this exact action and no files were modified since it failed. Modify the code first before re-testing."`
2. **كشف تكرار الخطأ:** يتم تطبيع الأخطاء وحساب بصمتها `errorFp`. إذا تكرر نفس الخطأ 3 مرات، يدخل النظام في طور إعادة التخطيط الإجباري.
3. **كشف تأرجح الملفات (Oscillation):** حفظ تجزئة محتوى كل ملف معدل (`SHA-256`). إذا أعاد تعديلٌ الملفَ إلى حالة سابقة مرّ بها خلال نفس الدورة، يُنبه النموذج فورًا بوجود تأرجح غير مثمر.
4. **كشف انعدام التقدم:** تعتبر الخطوة محققة للتقدم فقط إذا:
   - قرأت ملفًا جديدًا لم يُقرأ سابقًا.
   - أنتجت تعديلاً بملف أدى لتجزئة محتوى جديدة لم يسبق ظهورها.
   - أدت إلى نجاح أمر اختبار كان فاشلاً.
   - نقلت بندًا في `todo_write` إلى حالة `completed` أو `blocked`.
5. **ميزانيات فرعية للدورة:**
   - سقف أخطاء متتالية: 4 أخطاء.
   - سقف خطوات بلا تقدم: 5 خطوات.
   - سقف استدعاءات اختبارات: 10 تشغيلات كحد أقصى للدورة.
6. **إعادة التخطيط الإجباري (Forced Replan):** عند تكرار الفشل لمرتين متتاليتين، تُحقن رسالة توجيه إدارية قسرية في الخطوة التالية:
   `"[ORCHESTRATOR INTERVENTION] You failed 3 times consecutively. STOP repeating the previous attempt. Analyze the root cause, formulate a different hypothesis, or mark the step 'blocked' if the environment restricts it."`
7. **الإنهاء الرشيق والتصعيد للمستخدم:** عند استنفاد ميزانية انعدام التقدم (5 خطوات بلا تقدم)، تُجمد أدوات التعديل والتنفيذ لخطوة واحدة ختامية، ويُطلب من النموذج تقديم تقرير نهائي يوضح ما تم إنجازه، وما العائق البيئي الذي أوقف الاختبارات، ويسلّم المهمة بنجاح مع تجنيب المستخدم هدر التوكنات.

---

## 8. Context Optimization (استراتيجية تحسين السياق)

### أ. ما يجب عدم إعادة إرساله إطلاقًا (Never Re-send)
- **سلاسل التفكير التاريخية (`Reasoning`):** في [`toWireMessage()`](file:///D:/Khalid_Agent/packages/providers/src/client.ts#L223-L227)، يتم استبعاد حقول `reasoning_content` و `reasoning_details` لجميع الرسائل التاريخية السابقة وإرسالها فقط للرسالة الجارية إذا لزم الأمر.
- **نصوص المهارات المتكررة:** عدم إعادة إرسال نصوص المهارات المستدعاة عبر `use_skill` أكثر من مرة واحدة في السياق الفعّال.

### ب. ما يجب تقليمه واستبداله بمؤشر مختصر في الذاكرة (Pruning / Superseding)
- **قراءات الملفات المتقادمة (`Stale Reads`):** في [`buildMessages()`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts#L387)، إذا قُرئ الملف `App.tsx` في الخطوة 5 ثم عُدّل وقُرئ في الخطوة 15، تُستبدل مخرجات الخطوة 5 بسطر واحد:
  `"[Stale read of App.tsx superseded by step 15 — omitted to save context]"`
- **مخرجات الاختبارات القديمة:** الاحتفاظ بالمخرجات الكاملة لآخر استدعاءين فقط من `run_command`، واختزال ما قبلهما إلى سطر ملخص للنتيجة وكود الخروج.
- **مخرجات فحص العمليات:** الاحتفاظ بآخر مخرجات لـ `inspect_process` لكل عملية فقط وحذف السجلات القديمة من الذاكرة الفعالة.

### ج. ما يجب تلخيصه (Summarization & Limits)
- وضع سقف عملي لنافذة المحادثة الفعالة (`EFFECTIVE_WINDOW_LIMIT = 40,000` توكن) لتشغيل التلخيص في الوقت المناسب دون انتظار بلوغ 100,000+ توكن.
- إضافة آلية تلخيص احتياطية حتمية (Deterministic Truncation) في حال فشل استدعاء التلخيص بالنموذج لمنع تعطيل الضغط التلقائي.
- الاحتفاظ بجدول مصغر في السياق يسمى **سجل الإخفاقات (Failure Ledger)** لا يتجاوز 10 أسطر يلخص المحاولات السابقة الفاشلة حتى لا يكررها النموذج بعد التلخيص.

### د. ما يجب الاحتفاظ به حرفيًا (Keep Verbatim)
- طلب المستخدم الأصلي ومعايير القبول.
- قائمة المهام الحالية (`todo_write`).
- أحدث قراءة كاملة لكل ملف نشط.
- إرجاع مقتطف الأسطر المحيطة المحدثة ($\pm 5$ أسطر مع أرقامها) ضمن مخرجات `edit_file` حتى يرى النموذج نتيجة التعديل فورًا دون الحاجة لقراءة الملف مجددًا.

---

## 9. Recommended Implementation Order (خطة التنفيذ المقترحة)

| المرحلة | حزمة الإصلاح | الملفات المعنية | الأثر المتوقع | مستوى المخاطر |
| :--- | :--- | :--- | :--- | :--- |
| **المرحلة 1 (P0)** | **بناء `LoopGuard` وقيود التقدم:**<br>- كشف استدعاءات الأدوات المتطابقة.<br>- منع تشغيل نفس أمر الاختبار إذا لم تتغير الملفات.<br>- عدّاد انعدام التقدم وفرض إعادة التخطيط والتوقف الرشيق. | [`packages/core/src/conversation.ts`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts)<br>[`packages/core/src/tasks.ts`](file:///D:/Khalid_Agent/packages/core/src/tasks.ts) | **القضاء الفوري على دوامة الـ 50+50 خطوة** ومنع استنزاف موارد النظام. | منخفضة جدًا |
| **المرحلة 2 (P0)** | **إيقاف نزيف التوكنات وتقليم السياق:**<br>- إزالة التفكير القديم من `toWireMessage`.<br>- تقليم قراءات الملفات ومخرجات الأوامر المتقادمة داخل `buildMessages`.<br>- ضبط عتبة التلخيص التلقائي بسقف عملي آمن. | [`packages/providers/src/client.ts`](file:///D:/Khalid_Agent/packages/providers/src/client.ts)<br>[`packages/core/src/conversation.ts`](file:///D:/Khalid_Agent/packages/core/src/conversation.ts)<br>[`packages/core/src/context.ts`](file:///D:/Khalid_Agent/packages/core/src/context.ts) | **خفض استهلاك التوكنات بنسبة ~90%** وتثبيت نافذة السياق ضمن حدود آمنة. | منخفضة |
| **المرحلة 3 (P1)** | **ترقية أدوات الملفات والاختبارات:**<br>- إضافة حالة `blocked` لأداة `todo_write`.<br>- إرجاع الأسطر المعدلة في نتيجة `edit_file`، وفحص التطابق في `write_file`.<br>- إضافة معامل `cwd` اختياري لأدوات الأوامر وتصحيح كود خروج PowerShell. | [`packages/tools/src/todo.ts`](file:///D:/Khalid_Agent/packages/tools/src/todo.ts)<br>[`packages/tools/src/fs-tools.ts`](file:///D:/Khalid_Agent/packages/tools/src/fs-tools.ts)<br>[`packages/tools/src/shell.ts`](file:///D:/Khalid_Agent/packages/tools/src/shell.ts)<br>[`packages/tools/src/processes.ts`](file:///D:/Khalid_Agent/packages/tools/src/processes.ts) | القضاء على خطأ التعديل المتطابق وفك ارتباط الوكيل بمصيدة المهام العالقة. | متوسطة - منخفضة |
| **المرحلة 4 (P2)** | **ترشيد تكامل المهارات (Skills):**<br>- منع تكرار استدعاء نفس المهارة في الجلسة.<br>- طيّ المهارات التأسيسية بعد انتهاء مرحلتها الأولى في المشروع. | [`packages/core/src/skills.ts`](file:///D:/Khalid_Agent/packages/core/src/skills.ts) | تجنب تشتت انتباه النموذج وتوفير مساحة إضافية في نافذة السياق. | منخفضة |

---

## 10. Expected Result (النتائج المتوقعة بعد الإصلاح)

| المؤشر | الوضع الحالي (قبل الإصلاح) | الوضع المستهدف (بعد الإصلاح) |
| :--- | :--- | :--- |
| **عدد الخطوات للمهمة** | يستنفد 100 خطوة (50 + 50) دون وصول لنهاية طبيعية | ينجز المهمة بالكامل في **12 إلى 25 خطوة** فقط. |
| **إجمالي التوكنات المستهلكة** | قرابة 11 مليون توكن (~10,988,916) | **350,000 إلى 850,000 توكن** كحد أقصى (انخفاض يتجاوز 92%). |
| **حجم السياق في الخطوة الواحدة** | يتضخم حتى 100,000+ توكن | يستقر بين **8,000 و 25,000 توكن** للخطوة الواحدة. |
| **سلوك تعديل الملفات** | يفشل بـ `identical old_string/new_string` ويكرر المحاولة | يرى الأسطر المحيطة المحدثة مباشرة بعد التعديل، ويُمنع من إعادة نفس التعديل. |
| **سلوك الاختبارات الفاشلة** | يعيد تشغيل نفس الاختبار الفاشل عشرات المرات بلا تغيير بالكود | يُمنع من إعادة الاختبار إلا بعد تعديل كود حقيقي، وتُفرض إعادة التخطيط بعد فشلين. |
| **التعامل مع بيئة سطح المكتب** | يعلق في حلقة لا تنتهي بسبب خطوة اختبار `in_progress` | يضع الخطوة كـ `blocked` مع توضيح العائق البيئي ويسلم المشروع بتقرير مكتمل. |

---
*تم إنشاء هذا التقرير التوثيقي بناءً على الفحص المصدري المباشر لكود المشروع.*
