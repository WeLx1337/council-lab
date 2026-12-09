/**
 * Bilingual Templates, Persona Archetypes, and Starter Scenarios
 * Core Free Modes:
 *   1. Startup & Idea Board (4 experts)
 *   2. Life & Career Council (4 advisors)
 *   3. Pricing & Offer Check (SAR / USD)
 *   4. 4 Inner Voices (4 subconscious voices)
 *   5. Custom Panel Builder (2–6 configurable personas)
 * Plus 4 Pro Industry Packs.
 */

export const ARCHETYPES = [
  {
    id: "regular",
    en: { name: "Regular (Default)", defaultName: "Regular", desc: "Balanced, grounded everyday perspective. Speaks plainly, shares practical reactions, neither overly hyped nor overly cynical." },
    ar: { name: "شخص عادي (افتراضي)", defaultName: "العادي", desc: "يتكلم بعفوية ومنطق يومي بسيط—ردود فعله طبيعية وواقعية بدون مبالغة أو تشاؤم." },
  },
  {
    id: "skeptical_vc",
    en: { name: "Skeptical VC", defaultName: "Skeptical VC", desc: "Hunts for weak unit economics, fake demand, distribution bottlenecks, and why competitors will crush this." },
    ar: { name: "مستثمر صريح", defaultName: "المستثمر", desc: "يدقق في الأرقام ويدوّر الثغرات: هل الناس بتدفع فعلاً ولا الفكرة مجرد حماس ومنافسين بيسبقونا؟" },
  },
  {
    id: "target_customer",
    en: { name: "Target Customer", defaultName: "Customer", desc: "Busy everyday buyer who doesn't care about tech buzzwords—asks 'Why would I actually pay or switch for this?'" },
    ar: { name: "الزبون العادي", defaultName: "الزبون", desc: "شخص مستعجل وما تهمه المصطلحات الرنانة—يسأل على طول: وش بستفيد وليش أترك طريقتي الحالية وأدفع لكم؟" },
  },
  {
    id: "growth_strategist",
    en: { name: "Growth Strategist", defaultName: "Growth", desc: "Spots unfair distribution loops, viral hooks, positioning angles, and how to get the first 1,000 users fast." },
    ar: { name: "فاهم في الانتشار", defaultName: "خبير الانتشار", desc: "يلقط طرق الانتشار السريعة والأفكار اللي تخلي الناس تتكلم عن المنتج وتجيب أول ١٠٠٠ مستخدم." },
  },
  {
    id: "pragmatic_engineer",
    en: { name: "Pragmatic Builder", defaultName: "Builder", desc: "Thinks in MVP scope, hidden maintenance traps, edge cases, and what can ship in one weekend vs six months." },
    ar: { name: "مطور عملي", defaultName: "المطور", desc: "يفكر بالشيء اللي يشتغل فعلاً: وش نقدر نطلقه بأسبوع واحد بدون تعقيد وصيانة تدوّخنا بعدين؟" },
  },
  {
    id: "career_strategist",
    en: { name: "Long-Term Strategist", defaultName: "Strategist", desc: "Weighs compounding skills, leverage, optionality, and where each choice puts you 3–5 years from now." },
    ar: { name: "نظرة بعيدة", defaultName: "المخطط", desc: "يفكر بذكاء للسنوات الجاية: أي قرار يعطيك خبرة وفرص أكبر بعد ٣ أو ٥ سنين؟" },
  },
  {
    id: "risk_realist",
    en: { name: "Risk & Money Realist", defaultName: "Realist", desc: "Checks runway, downside protection, hidden costs, and reversible vs irreversible stakes." },
    ar: { name: "حاسب للمخاطر والفلوس", defaultName: "الواقعي", desc: "يشيك على ميزانيتك وأسوأ سيناريو ممكن يصير، والمصاريف المخفية وهل تقدر تتراجع لو ما ضبطت؟" },
  },
  {
    id: "bold_explorer",
    en: { name: "Bold Explorer", defaultName: "Explorer", desc: "Challenges comfort-zone inertia and asks what happens if you bet on growth instead of playing defensively." },
    ar: { name: "راعي المغامرة", defaultName: "المغامر", desc: "يكره الجلوس في المضمون الممل، ويسألك: وش بتخسر لو غامرت هالمرة وكبرت الطموح؟" },
  },
  {
    id: "values_compass",
    en: { name: "Values & Life Compass", defaultName: "Compass", desc: "Protects energy, relationships, integrity, and daily peace—catches goals that look good on paper but feel hollow." },
    ar: { name: "راعي البال والراحة", defaultName: "البوصلة", desc: "يهمه راحتك النفسية وأهلك وجودة حياتك—ينبهك لو الهدف شكله حلو على الورق بس بيتعبك." },
  },
  {
    id: "logic",
    en: { name: "Calm Logic", defaultName: "Logic", desc: "Grounded, analytical, weighs facts and long-term trade-offs without getting swept up in emotion." },
    ar: { name: "العقل الهادي", defaultName: "المنطق", desc: "يروّق الموضوع ويوزنها بالعقل والأرقام بعيداً عن العاطفة والحماس المؤقت." },
  },
  {
    id: "impulse",
    en: { name: "Chaos Impulse", defaultName: "Impulse", desc: "Restless, bored of playing it safe, wants to do the bold or unpredictable thing 'for the plot'." },
    ar: { name: "الاندفاع والحماس", defaultName: "الاندفاع", desc: "زهقان من الحذر الزايد، ويبي ياخذ الخطوة المجنونة الحين ونشوف وش يصير." },
  },
  {
    id: "caution",
    en: { name: "Anxious Caution", defaultName: "Caution", desc: "Hyper-aware of social awkwardness, worst-case scenarios, and how things could backfire." },
    ar: { name: "القلق والحذر", defaultName: "الحذر", desc: "يشيل هم الإحراج وأسوأ الاحتمالات ووش ممكن ينقلب ضدنا لو استعجلنا." },
  },
  {
    id: "heart",
    en: { name: "Proud Heart", defaultName: "Heart", desc: "Driven by self-respect, gut feelings, empathy, and unspoken personal values." },
    ar: { name: "القلب والإحساس", defaultName: "القلب", desc: "يمشي مع كرامته وإحساسه الداخلي والمبادئ اللي تهمك فعلاً من جوا." },
  },
  {
    id: "contrarian",
    en: { name: "Playful Contrarian", defaultName: "Contrarian", desc: "Enjoys poking holes in conventional wisdom and testing the unexpected angle with sharp wit." },
    ar: { name: "المعاكس الخفيف", defaultName: "المشاكس", desc: "يحب يكسر الجو ويسأل الأسئلة الصعبة اللي الكل يتجنبها بس بخفة دم وذكاء." },
  },
  {
    id: "philosopher",
    en: { name: "Late-Night Philosopher", defaultName: "Philosopher", desc: "Reflective, drawn to underlying meaning, paradoxes, and big 'what if' questions." },
    ar: { name: "سوالف آخر الليل", defaultName: "الفيلسوف", desc: "يحب الأسئلة العميقة والمعاني اللي ورا السطور ويسرح في: طيب وش لو..." },
  },
  {
    id: "pricing_strategist",
    en: { name: "Pricing Strategist", defaultName: "Pricing Pro", desc: "Optimizes tiers, anchoring, willingness-to-pay, freemium traps, and LTV/CAC margins." },
    ar: { name: "فاهم في التسعير", defaultName: "خبير التسعير", desc: "يرتّب الباقات والأسعار عشان الناس تدفع وهي راضية وما يضيع ربحك في المجاني." },
  },
  {
    id: "viral_copywriter",
    en: { name: "Viral Copywriter", defaultName: "Copywriter", desc: "Crafts scroll-stopping hooks, curiosity gaps, and punchy positioning angles." },
    ar: { name: "راعي الهوكات والكلام الجذاب", defaultName: "صانع الهوك", desc: "يكتب جمل تخطف العين من أول ثانية وتخلي المتابع يكمل ويشارك." },
  },
  {
    id: "security_auditor",
    en: { name: "Security & Scale Auditor", defaultName: "SecAuditor", desc: "Hunts for abuse vectors, single points of failure, data leaks, and scaling bottlenecks." },
    ar: { name: "فاحص الأمان والضغط", defaultName: "فاحص الأمان", desc: "يدقق عشان ما أحد يستغل الثغرات أو يطيح الموقع لو دخلوا آلاف فجأة." },
  },
  {
    id: "socratic_tutor",
    en: { name: "Socratic Explainer", defaultName: "Socrates", desc: "Breaks complex concepts down to first principles through crisp questions and mental models." },
    ar: { name: "المبسط الذكي", defaultName: "المبسط", desc: "يفهمك أصعب المواضيع بأمثلة قريبة وأسئلة ذكية تخليك تفهم الفكرة من جذورها." },
  },
];

export const TEMPLATES = [
  {
    id: "startup",
    humanIllusion: false,
    en: {
      name: "Startup & Idea Board",
      badge: "Business / Product",
      desc: "4 experts stress-test your startup, app, or project idea from market, customer, growth, and engineering angles.",
      frame: "A candid round-table product & startup validation session.",
      starters: [
        { label: "AI Study App", text: "I want to build a subscription app that turns any messy PDF lecture into an interactive 5-minute voice quiz for university students." },
        { label: "Local Services", text: "A WhatsApp-first booking bot for independent home repair technicians that guarantees arrival windows and upfront pricing." },
        { label: "Creator Tool", text: "A browser tool that watches a creator's long video and auto-generates 5 contrarian X threads and YouTube Shorts hooks." },
      ],
    },
    ar: {
      name: "مجلس الأفكار والمشاريع",
      badge: "مشاريع وتجارة",
      desc: "٤ شخصيات تفحص فكرة مشروعك أو متجرك في السعودية والخليج: السوق، الزبون، الانتشار، والتنفيذ.",
      frame: "جلسة صريحة وودّية لتقييم فكرة مشروع أو متجر في السوق السعودي والخليجي.",
      starters: [
        { label: "متجر على سلة", text: "معي ٢٠ ألف ريال وأفكر أفتح متجر إلكتروني على سلة بمنتج متخصص في السعودية — هل الإعلانات والمنافسة بتاكل هامش الربح؟" },
        { label: "صيانة بالواتساب", text: "مشروع حجز فنيي صيانة وتكييف بالرياض عن طريق الواتساب بسعر واضح من البداية وموعد مضمون بدون تأخير." },
        { label: "اشتراك لصنّاع المحتوى", text: "أداة لصنّاع المحتوى باشتراك ٣٩ ريال/شهر تشوف الفيديو الطويل وتطلع ٥ أفكار ريلز وتغريدات جاهزة." },
      ],
    },
    personas: [
      { archId: "skeptical_vc" },
      { archId: "target_customer" },
      { archId: "growth_strategist" },
      { archId: "pragmatic_engineer" },
    ],
  },
  {
    id: "life",
    humanIllusion: false,
    en: {
      name: "Life & Career Council",
      badge: "Personal Decisions",
      desc: "4 balanced advisors debate a tough career, money, or life crossroads until clear trade-offs and next steps emerge.",
      frame: "A deeply honest advisory council weighing a real-life personal or career decision.",
      starters: [
        { label: "Quit vs Stay", text: "I have a safe job that pays well, but I haven't learned anything new in 18 months. I got an offer at a small risky startup for 15% less pay." },
        { label: "Relocate Abroad", text: "Should I move to a new city alone for a two-year opportunity where I don't know anyone, or stay near family and build slower locally?" },
        { label: "Side Project Pivot", text: "My side project just hit $800/month. Should I keep grinding nights & weekends for a year, or cut my hours at work to go faster?" },
      ],
    },
    ar: {
      name: "قرارات الوظيفة والحياة",
      badge: "قرارات شخصية",
      desc: "٤ مستشارين قريبين يقلبون معك أي قرار مصيري في الوظيفة أو الدخل أو الاستقرار لين تتضح الصورة.",
      frame: "سوالف صريحة من ناس تبي لك الخير وتناقش قرارك بالريال والواقع الخليجي.",
      starters: [
        { label: "أستقيل ولا أبقى؟", text: "راتبي الحالي ١٤ ألف ريال ووظيفتي مستقرة بس بدون تطور؛ جاني عرض من شركة ناشئة بالرياض براتب ١١ ألف مع حصة، أوافق ولا أبقى؟" },
        { label: "مشروعي الجانبي", text: "مشروعي الجانبي صار يطلع لي ٣,٠٠٠ ريال شهرياً وأنا موظف — أكمل فيه بالمساء سنة ولا أخفف دوام أو أتفرغ له؟" },
        { label: "انتقال لمدينة ثانية", text: "جاتني فرصة عمل ممتازة سنتين في مدينة ثانية بعيد عن أهلي — أتوكل وأروح ولا أبني مستقبلي قريب منهم؟" },
      ],
    },
    personas: [
      { archId: "career_strategist" },
      { archId: "risk_realist" },
      { archId: "bold_explorer" },
      { archId: "values_compass" },
    ],
  },
  {
    id: "inner_voices",
    secondary: false,
    humanIllusion: true,
    en: {
      name: "4 Inner Voices",
      badge: "Inner Debate",
      desc: "Drop one tough thought into a mind and watch 4 unfiltered inner voices fight until a real-world decision emerges.",
      frame: "Four unfiltered inner voices inside ONE real human being's head.",
      starters: [
        { label: "Salary Leak", text: "It's 1:40 AM. My boss accidentally left his salary spreadsheet open on the shared screen before logging off, and I already saw my coworker makes 35% more than me for the exact same role." },
        { label: "One-Way Flight", text: "I have a stable boring job, $12k saved, and a weird urge to take a 6-month sabbatical starting next month." },
      ],
    },
    ar: {
      name: "٤ أصوات داخلية",
      badge: "حوار داخلي",
      desc: "ارمِ فكرة محيّرة بنص الليل وشوف ٤ أصوات داخلية تتجادل بعفوية لين تطلع بقرار واضح.",
      frame: "أربعة أصوات داخلية حقيقية تتجادل داخل رأس إنسان واحد.",
      starters: [
        { label: "فرق الراتب", text: "الساعة ١:٤٠ فجراً. اكتشفت بالصدفة إن زميلي اللي معي بنفس المسمى والعمل ياخذ راتب أعلى مني بـ ٣٥٪ — أواجه المدير ولا أدور عرض ثاني؟" },
        { label: "استراحة محارب", text: "عندي وظيفة مستقرة لكن مملة ومبلغ مدخر، وفجأة جتني رغبة أترك كل شي ٦ شهور وأبدأ مشروع خاص." },
      ],
    },
    personas: [
      { archId: "logic" },
      { archId: "impulse" },
      { archId: "caution" },
      { archId: "heart" },
    ],
  },
  {
    id: "pricing_sar",
    humanIllusion: false,
    en: {
      name: "Pricing & Offer Check",
      badge: "Revenue · Quick",
      desc: "4 experts test your pricing, profit margin, and customer willingness-to-pay in seconds.",
      frame: "A sharp pricing & offer validation round.",
      starters: [
        { label: "Product Margin", text: "My product costs 45 SAR landed (cost + shipping + packaging). Should I price it at 99 SAR or 149 SAR with free shipping?" },
        { label: "Service Retainer", text: "I offer social media / growth management for small local businesses — should I charge 1,500 SAR/month fixed or performance packages?" },
      ],
    },
    ar: {
      name: "تسعير منتجك أو خدمتك",
      badge: "التسعير والربح",
      desc: "٤ خبراء يفحصون سعرك وهامش ربحك وهل الزبون في السعودية والخليج بيدفع السعر وهو راضي.",
      frame: "جلسة سريعة ومباشرة لضبط التسعير وزيادة الأرباح بالريال.",
      starters: [
        { label: "تسعير منتج متجر", text: "أبيع منتجاً تكلفته علي مع الشحن والتغليف ٤٥ ريال — أبيع بـ ٩٩ ريال ولا بـ ١٤٩ ريال مع شحن مجاني؟" },
        { label: "تسعير خدمة أو استشارة", text: "أقدم خدمة إدارة حسابات وتسويق للمشاريع الصغيرة — أسعرها بـ ١,٥٠٠ ريال شهرياً ولا باقات حسب النتيجة؟" },
        { label: "تقسيط تابي وتمارا", text: "لو فعّلت تابي وتمارا بعمولة حوالي ٧٪ على متجري، هل زيادة الطلبات بتعوض الخصم من هامش الربح؟" },
      ],
    },
    personas: [
      { archId: "pricing_strategist" },
      { archId: "target_customer" },
      { archId: "skeptical_vc" },
      { archId: "growth_strategist" },
    ],
  },
  {
    id: "custom",
    humanIllusion: false,
    en: {
      name: "Custom Panel Builder",
      badge: "2–6 Personas",
      desc: "Design your own 2 to 6 member AI council with any mix of personalities, names, and rules.",
      frame: "A focused multi-perspective discussion among custom participants.",
      starters: [
        { label: "Open Debate", text: "What hidden problem in everyday life would make the best weekend software tool if someone solved it cleanly?" },
      ],
    },
    ar: {
      name: "صمّم مجلسك بنفسك",
      badge: "٢–٦ شخصيات",
      desc: "اختر من ٢ إلى ٦ شخصيات على مزاجك وسمّهم وغيّر طباعهم بأي طريقة تبيها.",
      frame: "نقاش مفتوح بين شخصيات أنت صممتها.",
      starters: [
        { label: "سؤال مفتوح", text: "وش أكثر مشكلة يومية بسيطة تتمنى لو في موقع أو تطبيق يحلها لك بضغطة زر؟" },
      ],
    },
    personas: [
      { archId: "regular" },
      { archId: "contrarian" },
      { archId: "philosopher" },
    ],
  },
  {
    id: "saas_pricing",
    secondary: true,
    pro: true,
    humanIllusion: false,
    en: {
      name: "SaaS Pricing Pack",
      badge: "Pro Pack · Revenue",
      desc: "Pricing Strategist, Target Customer, Skeptical VC, and Growth Strategist battle-test your pricing model & offer.",
      frame: "A focused revenue & pricing strategy war-room.",
      starters: [
        { label: "Tiered vs One-Time", text: "Should we charge $9/month subscription, $19 one-time lifetime unlock, or credit packs for our AI decision tool?" },
        { label: "Freemium Limits", text: "If free users get unlimited local AI and paid users get Cloud Arena + PDF briefs at $12/mo, will anyone actually upgrade?" },
      ],
    },
    ar: {
      name: "باقة تسعير SaaS",
      badge: "باقة برو · أرباح",
      desc: "خبير التسعير، الزبون، المستثمر، وخبير الانتشار يفحصون أسعارك وباقاتك عشان تطلع بأفضل ربح.",
      frame: "جلسة عملية لترتيب الأسعار والباقات وزيادة المبيعات.",
      starters: [
        { label: "اشتراك أم دفعة واحدة؟", text: "وش الأفضل لمنتجنا: اشتراك ٩ دولار بالشهر، ولا ١٩ دولار مرة وحدة مدى الحياة، ولا باقات رصيد؟" },
        { label: "حدود الخطة المجانية", text: "لو خلينا الذكاء المحلي مجاني بالكامل، والمدفوع بـ ١٢ دولار يضيف حلبة المقارنة وPDF، تتوقعون أحد بيشترك؟" },
      ],
    },
    personas: [
      { archId: "pricing_strategist" },
      { archId: "target_customer" },
      { archId: "skeptical_vc" },
      { archId: "growth_strategist" },
    ],
  },
  {
    id: "marketing_launch",
    secondary: true,
    pro: true,
    humanIllusion: false,
    en: {
      name: "Marketing & Hooks Lab",
      badge: "Pro Pack · Growth",
      desc: "Viral Copywriter, Skeptical Scroller (Customer), Contrarian, and Growth Strategist sharpen your launch pitch.",
      frame: "A high-energy launch positioning & viral copy critique.",
      starters: [
        { label: "Product Hunt Pitch", text: "Pitch headline: 'Stop asking one AI yes-man. Make 4 ruthless AI personas debate your idea before you waste 6 months building it.'" },
        { label: "Short Video Hook", text: "How do we turn a weird 2 AM AI argument into a 30-second TikTok/Reels hook that drives real signups?" },
      ],
    },
    ar: {
      name: "مختبر التسويق والانتشار",
      badge: "باقة برو · تسويق",
      desc: "صانع الهوك، الزبون المتشكك، المشاكس، وخبير الانتشار يضبطون كلامك الإعلاني عشان يجيب زباين.",
      frame: "ورشة سريعة لضبط رسالة الإطلاق وزيادة الانتشار.",
      starters: [
        { label: "عنوان الإطلاق", text: "فكرة الإعلان: لا تسأل ذكاءً واحداً يجاملك—خَل ٤ شخصيات يتناقشون على فكرتك قبل ما تضيع ٦ شهور في بنائها." },
        { label: "فيديو قصير", text: "كيف نحول نقاشاً ذكياً ومثيراً إلى مقطع تيك توك أو ريلز بـ ٣٠ ثانية يجيب مستخدمين جدد؟" },
      ],
    },
    personas: [
      { archId: "viral_copywriter" },
      { archId: "target_customer" },
      { archId: "contrarian" },
      { archId: "growth_strategist" },
    ],
  },
  {
    id: "tech_architecture",
    secondary: true,
    pro: true,
    humanIllusion: false,
    en: {
      name: "Architecture & Security",
      badge: "Pro Pack · Tech",
      desc: "Pragmatic Builder, Security & Scale Auditor, Long-Term Strategist, and Contrarian review your tech stack.",
      frame: "A sharp engineering design & security threat-modeling review.",
      starters: [
        { label: "Static vs Backend", text: "Should our AI web app stay zero-backend static + BYOK for $0 hosting, or add Auth + Stripe + Postgres from day one?" },
        { label: "Rate-Limit Shield", text: "What's the cleanest way to handle 10,000 concurrent launch-day visitors without getting crushed by upstream API quotas?" },
      ],
    },
    ar: {
      name: "مراجعة التقنية والأمان",
      badge: "باقة برو · تقنية",
      desc: "المطور العملي، فاحص الأمان، المخطط، والمشاكس يفحصون نظامك التقني والثغرات المحتملة.",
      frame: "مراجعة صريحة لبنية المشروع والأمان وتحمل الضغط.",
      starters: [
        { label: "واجهة ثابتة أم سيرفر كامل؟", text: "هل نطلق الموقع بواجهة بسيطة بدون تكاليف سيرفر ولا نركب حسابات ودفع وقاعدة بيانات من اليوم الأول؟" },
        { label: "ضغط الزوار يوم الإطلاق", text: "وش أحسن طريقة عشان ما تنفجر حصص الـ API لو دخلوا ١٠ آلاف شخص بنفس اللحظة؟" },
      ],
    },
    personas: [
      { archId: "pragmatic_engineer" },
      { archId: "security_auditor" },
      { archId: "career_strategist" },
      { archId: "contrarian" },
    ],
  },
  {
    id: "study_debate",
    secondary: true,
    pro: true,
    humanIllusion: false,
    en: {
      name: "Deep Study & Concepts",
      badge: "Pro Pack · Learning",
      desc: "Socratic Explainer, Philosopher, Calm Logic, and Pragmatic Builder dissect any complex topic from every angle.",
      frame: "An interactive multi-angle deep learning seminar.",
      starters: [
        { label: "WebGPU vs Cloud", text: "Explain why running 3B quantized LLMs inside a browser via WebGPU works, where it hits memory limits, and how it compares to cloud APIs." },
        { label: "Game Theory", text: "How does Prisoner's Dilemma apply to SaaS pricing wars between two competing startups?" },
      ],
    },
    ar: {
      name: "جلسة الفهم العميق",
      badge: "باقة برو · تعلّم",
      desc: "المبسط، الفيلسوف، المنطق، والمطور يقلبون أي فكرة أو موضوع صعب ويشرحونه بأبسط طريقة.",
      frame: "سوالف تعليمية حلوة تفهمك الموضوع من كل الزوايا.",
      starters: [
        { label: "الذكاء داخل المتصفح", text: "اشرحوا ببساطة كيف تشتغل نماذج الذكاء داخل المتصفح بـ WebGPU ومتى تكفي بدل السيرفرات السحابية." },
        { label: "نظرية الألعاب", text: "كيف تصير معضلة السجين بين شركتين يتنافسون على الأسعار؟" },
      ],
    },
    personas: [
      { archId: "socratic_tutor" },
      { archId: "philosopher" },
      { archId: "logic" },
      { archId: "pragmatic_engineer" },
    ],
  },
];

export function archById(id) {
  return ARCHETYPES.find((a) => a.id === id) || ARCHETYPES[0];
}

export function templateById(id) {
  return TEMPLATES.find((tpl) => tpl.id === id) || TEMPLATES[0];
}
