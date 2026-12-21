// Device diagnostics owns its own copy. English is canonical and the fallback
// for any locale without its own entry; `satisfies` makes a missing or extra
// key a type error. `{minutes}` and `{state}` are filled in by `fill`.
const en = {
  pageLabel: "Device diagnostics",
  sectionTitle: "Share this device",
  switchLabel: "Let agents see this device (1 hour)",
  consent: "Agents in your own private chats can read this device’s live state, events, console and errors while this is on. The AI model running that chat sees what it reads. It turns itself off after 1 hour. Never collected: message and draft text, files, request bodies and headers, passwords and tokens.",
  unsupported: "This version of the app can’t share diagnostics.",
  forbidden: "This device isn’t allowed to share diagnostics. The owner can allow it in Polyth Link → Permissions.",
  failed: "Couldn’t start sharing. Try again.",
  statusLine: "Shared · {minutes} min left · {state}",
  connected: "Connected",
  reconnecting: "Reconnecting",
  stop: "Stop",
  notifTitle: "Agents can see this device · {minutes} min",
  notifRead: "Read just now",
  notifDismiss: "Stop sharing",
};

export type DeviceDebugStrings = typeof en;

const uk = {
  pageLabel: "Діагностика пристрою",
  sectionTitle: "Поділитися цим пристроєм",
  switchLabel: "Дозволити агентам бачити цей пристрій (1 год)",
  consent: "Агенти у ваших власних приватних чатах можуть читати живий стан, події, консоль і помилки цього пристрою, поки це ввімкнено. Модель ШІ, на якій працює той чат, бачить усе, що прочитає. Доступ вимикається сам через 1 годину. Ніколи не збирається: текст повідомлень і чернеток, файли, тіла та заголовки запитів, паролі й токени.",
  unsupported: "Ця версія застосунку не вміє ділитися діагностикою.",
  forbidden: "Цьому пристрою не дозволено ділитися діагностикою. Власник може дозволити це в Polyth Link → Дозволи.",
  failed: "Не вдалося почати. Спробуйте ще раз.",
  statusLine: "Доступ відкрито · лишилося {minutes} хв · {state}",
  connected: "Підключено",
  reconnecting: "Перепідключення",
  stop: "Зупинити",
  notifTitle: "Агенти бачать цей пристрій · {minutes} хв",
  notifRead: "Щойно прочитано",
  notifDismiss: "Зупинити доступ",
} satisfies DeviceDebugStrings;

const de = {
  pageLabel: "Gerätediagnose",
  sectionTitle: "Dieses Gerät freigeben",
  switchLabel: "Agenten dieses Gerät sehen lassen (1 Stunde)",
  consent: "Agenten in deinen eigenen privaten Chats können den Live-Zustand, die Ereignisse, die Konsole und die Fehler dieses Geräts lesen, solange das aktiv ist. Das KI-Modell, das diesen Chat ausführt, sieht, was es liest. Die Freigabe endet automatisch nach 1 Stunde. Nie erfasst: Nachrichten- und Entwurfstexte, Dateien, Request-Bodys und -Header, Passwörter und Tokens.",
  unsupported: "Diese App-Version kann keine Diagnose freigeben.",
  forbidden: "Dieses Gerät darf keine Diagnose freigeben. Der Eigentümer kann das in Polyth Link → Berechtigungen erlauben.",
  failed: "Freigabe konnte nicht gestartet werden. Versuche es erneut.",
  statusLine: "Freigegeben · noch {minutes} Min. · {state}",
  connected: "Verbunden",
  reconnecting: "Verbindung wird erneuert",
  stop: "Beenden",
  notifTitle: "Agenten sehen dieses Gerät · {minutes} Min.",
  notifRead: "Gerade gelesen",
  notifDismiss: "Freigabe beenden",
} satisfies DeviceDebugStrings;

const fr = {
  pageLabel: "Diagnostic de l’appareil",
  sectionTitle: "Partager cet appareil",
  switchLabel: "Laisser les agents voir cet appareil (1 heure)",
  consent: "Les agents de vos propres discussions privées peuvent lire l’état en direct, les événements, la console et les erreurs de cet appareil tant que cette option est activée. Le modèle d’IA qui exécute cette discussion voit ce qu’il lit. Le partage s’arrête tout seul après 1 heure. Jamais collectés : texte des messages et des brouillons, fichiers, corps et en-têtes de requêtes, mots de passe et jetons.",
  unsupported: "Cette version de l’app ne peut pas partager de diagnostic.",
  forbidden: "Cet appareil n’est pas autorisé à partager de diagnostic. Le propriétaire peut l’autoriser dans Polyth Link → Autorisations.",
  failed: "Impossible de démarrer le partage. Réessayez.",
  statusLine: "Partagé · {minutes} min restantes · {state}",
  connected: "Connecté",
  reconnecting: "Reconnexion",
  stop: "Arrêter",
  notifTitle: "Les agents voient cet appareil · {minutes} min",
  notifRead: "Lu à l’instant",
  notifDismiss: "Arrêter le partage",
} satisfies DeviceDebugStrings;

const pl = {
  pageLabel: "Diagnostyka urządzenia",
  sectionTitle: "Udostępnij to urządzenie",
  switchLabel: "Pozwól agentom widzieć to urządzenie (1 godz.)",
  consent: "Agenci w Twoich własnych prywatnych czatach mogą czytać bieżący stan, zdarzenia, konsolę i błędy tego urządzenia, dopóki ta opcja jest włączona. Model AI obsługujący ten czat widzi to, co odczyta. Wyłącza się sama po 1 godzinie. Nigdy nie zbieramy: treści wiadomości i szkiców, plików, treści i nagłówków żądań, haseł ani tokenów.",
  unsupported: "Ta wersja aplikacji nie może udostępniać diagnostyki.",
  forbidden: "To urządzenie nie może udostępniać diagnostyki. Właściciel może na to zezwolić w Polyth Link → Uprawnienia.",
  failed: "Nie udało się rozpocząć udostępniania. Spróbuj ponownie.",
  statusLine: "Udostępniono · zostało {minutes} min · {state}",
  connected: "Połączono",
  reconnecting: "Łączenie ponowne",
  stop: "Zatrzymaj",
  notifTitle: "Agenci widzą to urządzenie · {minutes} min",
  notifRead: "Właśnie odczytano",
  notifDismiss: "Zatrzymaj udostępnianie",
} satisfies DeviceDebugStrings;

const ptBR = {
  pageLabel: "Diagnóstico do dispositivo",
  sectionTitle: "Compartilhar este dispositivo",
  switchLabel: "Deixar os agentes verem este dispositivo (1 hora)",
  consent: "Agentes nos seus próprios chats privados podem ler o estado ao vivo, os eventos, o console e os erros deste dispositivo enquanto isto estiver ativado. O modelo de IA que executa esse chat vê o que ele lê. Desliga sozinho após 1 hora. Nunca coletamos: texto de mensagens e rascunhos, arquivos, corpos e cabeçalhos de requisições, senhas e tokens.",
  unsupported: "Esta versão do app não pode compartilhar diagnósticos.",
  forbidden: "Este dispositivo não tem permissão para compartilhar diagnósticos. O proprietário pode permitir em Polyth Link → Permissões.",
  failed: "Não foi possível iniciar o compartilhamento. Tente de novo.",
  statusLine: "Compartilhado · restam {minutes} min · {state}",
  connected: "Conectado",
  reconnecting: "Reconectando",
  stop: "Parar",
  notifTitle: "Agentes veem este dispositivo · {minutes} min",
  notifRead: "Lido agora há pouco",
  notifDismiss: "Parar de compartilhar",
} satisfies DeviceDebugStrings;

const pt = {
  pageLabel: "Diagnóstico do dispositivo",
  sectionTitle: "Partilhar este dispositivo",
  switchLabel: "Deixar os agentes verem este dispositivo (1 hora)",
  consent: "Os agentes nas suas próprias conversas privadas podem ler o estado em direto, os eventos, a consola e os erros deste dispositivo enquanto isto estiver ativo. O modelo de IA que executa essa conversa vê o que ele lê. Desliga-se sozinho após 1 hora. Nunca recolhemos: texto de mensagens e rascunhos, ficheiros, corpos e cabeçalhos de pedidos, palavras-passe e tokens.",
  unsupported: "Esta versão da app não pode partilhar diagnósticos.",
  forbidden: "Este dispositivo não tem permissão para partilhar diagnósticos. O proprietário pode permitir em Polyth Link → Permissões.",
  failed: "Não foi possível iniciar a partilha. Tente novamente.",
  statusLine: "Partilhado · faltam {minutes} min · {state}",
  connected: "Ligado",
  reconnecting: "A religar",
  stop: "Parar",
  notifTitle: "Os agentes veem este dispositivo · {minutes} min",
  notifRead: "Lido agora mesmo",
  notifDismiss: "Parar de partilhar",
} satisfies DeviceDebugStrings;

const it = {
  pageLabel: "Diagnostica del dispositivo",
  sectionTitle: "Condividi questo dispositivo",
  switchLabel: "Consenti agli agenti di vedere questo dispositivo (1 ora)",
  consent: "Gli agenti nelle tue chat private possono leggere lo stato in tempo reale, gli eventi, la console e gli errori di questo dispositivo finché l’opzione è attiva. Il modello di IA che esegue quella chat vede ciò che legge. Si disattiva da sola dopo 1 ora. Mai raccolti: testo di messaggi e bozze, file, corpi e intestazioni delle richieste, password e token.",
  unsupported: "Questa versione dell’app non può condividere la diagnostica.",
  forbidden: "Questo dispositivo non può condividere la diagnostica. Il proprietario può consentirlo in Polyth Link → Autorizzazioni.",
  failed: "Impossibile avviare la condivisione. Riprova.",
  statusLine: "Condiviso · mancano {minutes} min · {state}",
  connected: "Connesso",
  reconnecting: "Riconnessione",
  stop: "Interrompi",
  notifTitle: "Gli agenti vedono questo dispositivo · {minutes} min",
  notifRead: "Letto proprio ora",
  notifDismiss: "Interrompi la condivisione",
} satisfies DeviceDebugStrings;

const es = {
  pageLabel: "Diagnóstico del dispositivo",
  sectionTitle: "Compartir este dispositivo",
  switchLabel: "Dejar que los agentes vean este dispositivo (1 hora)",
  consent: "Los agentes de tus propios chats privados pueden leer el estado en vivo, los eventos, la consola y los errores de este dispositivo mientras esto esté activado. El modelo de IA que ejecuta ese chat ve lo que lee. Se desactiva solo tras 1 hora. Nunca se recopila: texto de mensajes y borradores, archivos, cuerpos y encabezados de solicitudes, contraseñas ni tokens.",
  unsupported: "Esta versión de la app no puede compartir diagnósticos.",
  forbidden: "Este dispositivo no tiene permiso para compartir diagnósticos. El propietario puede permitirlo en Polyth Link → Permisos.",
  failed: "No se pudo iniciar el uso compartido. Inténtalo de nuevo.",
  statusLine: "Compartido · quedan {minutes} min · {state}",
  connected: "Conectado",
  reconnecting: "Reconectando",
  stop: "Detener",
  notifTitle: "Los agentes ven este dispositivo · {minutes} min",
  notifRead: "Leído hace un momento",
  notifDismiss: "Dejar de compartir",
} satisfies DeviceDebugStrings;

const zhCN = {
  pageLabel: "设备诊断",
  sectionTitle: "共享此设备",
  switchLabel: "允许智能体查看此设备（1 小时）",
  consent: "开启期间，你自己的私密聊天中的智能体可以读取此设备的实时状态、事件、控制台和错误。运行该聊天的 AI 模型会看到它读取的内容。1 小时后会自动关闭。绝不收集：消息和草稿文本、文件、请求正文和请求头、密码和令牌。",
  unsupported: "此版本的应用无法共享诊断信息。",
  forbidden: "此设备不允许共享诊断信息。所有者可以在 Polyth Link → 权限 中允许。",
  failed: "无法开始共享，请重试。",
  statusLine: "共享中 · 剩余 {minutes} 分钟 · {state}",
  connected: "已连接",
  reconnecting: "正在重新连接",
  stop: "停止",
  notifTitle: "智能体可查看此设备 · {minutes} 分钟",
  notifRead: "刚刚读取",
  notifDismiss: "停止共享",
} satisfies DeviceDebugStrings;

const bg = {
  pageLabel: "Диагностика на устройството",
  sectionTitle: "Споделяне на това устройство",
  switchLabel: "Позволи на агентите да виждат това устройство (1 час)",
  consent: "Агентите във вашите собствени лични чатове могат да четат текущото състояние, събитията, конзолата и грешките на това устройство, докато това е включено. ИИ моделът, който изпълнява този чат, вижда прочетеното. Изключва се сам след 1 час. Никога не се събират: текст на съобщения и чернови, файлове, тела и заглавки на заявки, пароли и токени.",
  unsupported: "Тази версия на приложението не може да споделя диагностика.",
  forbidden: "На това устройство не е разрешено да споделя диагностика. Собственикът може да го позволи в Polyth Link → Разрешения.",
  failed: "Споделянето не можа да започне. Опитайте отново.",
  statusLine: "Споделено · остават {minutes} мин · {state}",
  connected: "Свързано",
  reconnecting: "Повторно свързване",
  stop: "Спри",
  notifTitle: "Агентите виждат това устройство · {minutes} мин",
  notifRead: "Току-що прочетено",
  notifDismiss: "Спри споделянето",
} satisfies DeviceDebugStrings;

const ar = {
  pageLabel: "تشخيص الجهاز",
  sectionTitle: "مشاركة هذا الجهاز",
  switchLabel: "السماح للوكلاء برؤية هذا الجهاز (ساعة واحدة)",
  consent: "يمكن للوكلاء في محادثاتك الخاصة قراءة الحالة المباشرة لهذا الجهاز وأحداثه ووحدة التحكم والأخطاء ما دام هذا الخيار مفعّلًا. يرى نموذج الذكاء الاصطناعي الذي يشغّل تلك المحادثة ما يقرؤه. يتوقف تلقائيًا بعد ساعة واحدة. لا يُجمع أبدًا: نص الرسائل والمسودات والملفات ومتون الطلبات ورؤوسها وكلمات المرور والرموز.",
  unsupported: "لا يمكن لهذا الإصدار من التطبيق مشاركة التشخيص.",
  forbidden: "لا يُسمح لهذا الجهاز بمشاركة التشخيص. يمكن للمالك السماح بذلك من Polyth Link ← الأذونات.",
  failed: "تعذّر بدء المشاركة. حاول مرة أخرى.",
  statusLine: "مشارَك · متبقٍّ {minutes} دقيقة · {state}",
  connected: "متصل",
  reconnecting: "جارٍ إعادة الاتصال",
  stop: "إيقاف",
  notifTitle: "الوكلاء يرون هذا الجهاز · {minutes} دقيقة",
  notifRead: "قُرئ للتو",
  notifDismiss: "إيقاف المشاركة",
} satisfies DeviceDebugStrings;

const CATALOGS: Readonly<Record<string, DeviceDebugStrings>> = {
  en, uk, de, fr, pl, "pt-BR": ptBR, pt, it, es, "zh-CN": zhCN, bg, ar,
};

/** Exact host locale first, then its language (`uk-UA` → `uk`, `zh` → `zh-CN`), then English. */
export function deviceDebugStrings(locale: string): DeviceDebugStrings {
  const language = locale.split("-")[0]!.toLowerCase();
  return CATALOGS[locale] ?? CATALOGS[language] ?? (language === "zh" ? zhCN : en);
}

export const DEVICE_DEBUG_CATALOGS = CATALOGS;

export function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key] ?? ""));
}
