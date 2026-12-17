export interface ImageCopy {
  title: string;
  description: string;
  section: string;
  enabled: string;
  enabledDescription: string;
  model: string;
  modelHint: string;
  modelPlaceholder: string;
  chooseToFinish: string;
  noModelsTitle: string;
  noModelsBody: string;
  openProviders: string;
  /** `{model}` is replaced with the saved model's label. */
  modelUnavailable: string;
  adminOnly: string;
  loading: string;
  loadFailed: string;
}

const EN: ImageCopy = {
  title: "Images",
  description: "Let agents generate and edit images with a model you choose, billed by its provider.",
  section: "Image generation",
  enabled: "Images",
  enabledDescription: "Let agents generate and edit images with a model you choose, billed by its provider.",
  model: "Image model",
  modelHint: "Only models that can generate images are listed.",
  modelPlaceholder: "Choose a model",
  chooseToFinish: "Choose a model to finish turning this on.",
  noModelsTitle: "No connected model can generate images",
  noModelsBody: "Connect Google Gemini, OpenAI with an API key, or OpenRouter in Providers & Models. Models that can output images then appear here.",
  openProviders: "Open Providers & Models",
  modelUnavailable: "{model} is not available right now. Choose another model.",
  adminOnly: "Only Space admins can change these settings.",
  loading: "Loading image settings…",
  loadFailed: "Image settings could not be loaded",
};

const UK: ImageCopy = {
  title: "Зображення",
  description: "Дозвольте агентам створювати й редагувати зображення моделлю на ваш вибір; оплату бере її постачальник.",
  section: "Створення зображень",
  enabled: "Зображення",
  enabledDescription: "Дозвольте агентам створювати й редагувати зображення моделлю на ваш вибір; оплату бере її постачальник.",
  model: "Модель зображень",
  modelHint: "Тут лише моделі, які вміють створювати зображення.",
  modelPlaceholder: "Виберіть модель",
  chooseToFinish: "Виберіть модель, щоб завершити вмикання.",
  noModelsTitle: "Немає підключеної моделі, що створює зображення",
  noModelsBody: "Підключіть Google Gemini, OpenAI з ключем API або OpenRouter у розділі «Постачальники та моделі». Після цього тут з’являться моделі, що вміють створювати зображення.",
  openProviders: "Відкрити «Постачальники та моделі»",
  modelUnavailable: "Модель {model} зараз недоступна. Виберіть іншу.",
  adminOnly: "Ці налаштування можуть змінювати лише адміністратори простору.",
  loading: "Завантаження налаштувань зображень…",
  loadFailed: "Не вдалося завантажити налаштування зображень",
};

const DE: ImageCopy = {
  title: "Bilder",
  description: "Agenten Bilder erzeugen und bearbeiten lassen, mit einem Modell deiner Wahl. Abgerechnet wird über dessen Anbieter.",
  section: "Bilderzeugung",
  enabled: "Bilder",
  enabledDescription: "Agenten Bilder erzeugen und bearbeiten lassen, mit einem Modell deiner Wahl. Abgerechnet wird über dessen Anbieter.",
  model: "Bildmodell",
  modelHint: "Es werden nur Modelle angezeigt, die Bilder erzeugen können.",
  modelPlaceholder: "Modell auswählen",
  chooseToFinish: "Wähle ein Modell, um die Aktivierung abzuschließen.",
  noModelsTitle: "Kein verbundenes Modell kann Bilder erzeugen",
  noModelsBody: "Verbinde Google Gemini, OpenAI mit einem API-Schlüssel oder OpenRouter unter „Anbieter & Modelle“. Modelle, die Bilder ausgeben können, erscheinen dann hier.",
  openProviders: "„Anbieter & Modelle“ öffnen",
  modelUnavailable: "{model} ist gerade nicht verfügbar. Wähle ein anderes Modell.",
  adminOnly: "Nur Space-Admins können diese Einstellungen ändern.",
  loading: "Bildeinstellungen werden geladen …",
  loadFailed: "Die Bildeinstellungen konnten nicht geladen werden",
};

const FR: ImageCopy = {
  title: "Images",
  description: "Laissez les agents créer et retoucher des images avec le modèle de votre choix, facturé par son fournisseur.",
  section: "Génération d’images",
  enabled: "Images",
  enabledDescription: "Laissez les agents créer et retoucher des images avec le modèle de votre choix, facturé par son fournisseur.",
  model: "Modèle d’image",
  modelHint: "Seuls les modèles capables de générer des images sont listés.",
  modelPlaceholder: "Choisir un modèle",
  chooseToFinish: "Choisissez un modèle pour terminer l’activation.",
  noModelsTitle: "Aucun modèle connecté ne peut générer d’images",
  noModelsBody: "Connectez Google Gemini, OpenAI avec une clé d’API ou OpenRouter dans « Fournisseurs et modèles ». Les modèles capables de produire des images apparaîtront alors ici.",
  openProviders: "Ouvrir « Fournisseurs et modèles »",
  modelUnavailable: "{model} n’est pas disponible pour le moment. Choisissez un autre modèle.",
  adminOnly: "Seuls les administrateurs de l’Espace peuvent modifier ces réglages.",
  loading: "Chargement des réglages d’images…",
  loadFailed: "Impossible de charger les réglages d’images",
};

const PL: ImageCopy = {
  title: "Obrazy",
  description: "Pozwól agentom tworzyć i edytować obrazy za pomocą wybranego modelu; rozlicza je jego dostawca.",
  section: "Generowanie obrazów",
  enabled: "Obrazy",
  enabledDescription: "Pozwól agentom tworzyć i edytować obrazy za pomocą wybranego modelu; rozlicza je jego dostawca.",
  model: "Model obrazów",
  modelHint: "Na liście są tylko modele, które potrafią generować obrazy.",
  modelPlaceholder: "Wybierz model",
  chooseToFinish: "Wybierz model, aby dokończyć włączanie.",
  noModelsTitle: "Żaden połączony model nie potrafi generować obrazów",
  noModelsBody: "Połącz Google Gemini, OpenAI z kluczem API lub OpenRouter w sekcji „Dostawcy i modele”. Modele zdolne tworzyć obrazy pojawią się wtedy tutaj.",
  openProviders: "Otwórz „Dostawcy i modele”",
  modelUnavailable: "Model {model} jest teraz niedostępny. Wybierz inny.",
  adminOnly: "Te ustawienia mogą zmieniać tylko administratorzy przestrzeni.",
  loading: "Wczytywanie ustawień obrazów…",
  loadFailed: "Nie udało się wczytać ustawień obrazów",
};

const PT_BR: ImageCopy = {
  title: "Imagens",
  description: "Deixe os agentes gerarem e editarem imagens com um modelo à sua escolha, cobrado pelo provedor dele.",
  section: "Geração de imagens",
  enabled: "Imagens",
  enabledDescription: "Deixe os agentes gerarem e editarem imagens com um modelo à sua escolha, cobrado pelo provedor dele.",
  model: "Modelo de imagem",
  modelHint: "Só aparecem modelos que conseguem gerar imagens.",
  modelPlaceholder: "Escolha um modelo",
  chooseToFinish: "Escolha um modelo para concluir a ativação.",
  noModelsTitle: "Nenhum modelo conectado consegue gerar imagens",
  noModelsBody: "Conecte o Google Gemini, a OpenAI com uma chave de API ou o OpenRouter em “Provedores e modelos”. Os modelos que geram imagens aparecem aqui em seguida.",
  openProviders: "Abrir “Provedores e modelos”",
  modelUnavailable: "{model} não está disponível agora. Escolha outro modelo.",
  adminOnly: "Somente administradores do Space podem alterar estas configurações.",
  loading: "Carregando configurações de imagens…",
  loadFailed: "Não foi possível carregar as configurações de imagens",
};

const PT: ImageCopy = {
  title: "Imagens",
  description: "Permita que os agentes criem e editem imagens com um modelo à sua escolha, faturado pelo respetivo fornecedor.",
  section: "Criação de imagens",
  enabled: "Imagens",
  enabledDescription: "Permita que os agentes criem e editem imagens com um modelo à sua escolha, faturado pelo respetivo fornecedor.",
  model: "Modelo de imagem",
  modelHint: "Só são listados modelos que conseguem criar imagens.",
  modelPlaceholder: "Escolher um modelo",
  chooseToFinish: "Escolha um modelo para concluir a ativação.",
  noModelsTitle: "Nenhum modelo ligado consegue criar imagens",
  noModelsBody: "Ligue o Google Gemini, a OpenAI com uma chave de API ou o OpenRouter em «Fornecedores e Modelos». Os modelos que produzem imagens aparecem então aqui.",
  openProviders: "Abrir «Fornecedores e Modelos»",
  modelUnavailable: "{model} não está disponível neste momento. Escolha outro modelo.",
  adminOnly: "Só os administradores do Space podem alterar estas definições.",
  loading: "A carregar as definições de imagens…",
  loadFailed: "Não foi possível carregar as definições de imagens",
};

const IT: ImageCopy = {
  title: "Immagini",
  description: "Lascia che gli agenti creino e modifichino immagini con un modello a tua scelta, fatturato dal suo fornitore.",
  section: "Generazione di immagini",
  enabled: "Immagini",
  enabledDescription: "Lascia che gli agenti creino e modifichino immagini con un modello a tua scelta, fatturato dal suo fornitore.",
  model: "Modello per le immagini",
  modelHint: "Sono elencati solo i modelli in grado di generare immagini.",
  modelPlaceholder: "Scegli un modello",
  chooseToFinish: "Scegli un modello per completare l’attivazione.",
  noModelsTitle: "Nessun modello collegato può generare immagini",
  noModelsBody: "Collega Google Gemini, OpenAI con una chiave API oppure OpenRouter in «Fornitori e modelli». I modelli che producono immagini compariranno qui.",
  openProviders: "Apri «Fornitori e modelli»",
  modelUnavailable: "{model} non è disponibile al momento. Scegli un altro modello.",
  adminOnly: "Solo gli amministratori dello Space possono modificare queste impostazioni.",
  loading: "Caricamento delle impostazioni immagini…",
  loadFailed: "Impossibile caricare le impostazioni delle immagini",
};

const ES: ImageCopy = {
  title: "Imágenes",
  description: "Deja que los agentes generen y editen imágenes con el modelo que elijas, facturado por su proveedor.",
  section: "Generación de imágenes",
  enabled: "Imágenes",
  enabledDescription: "Deja que los agentes generen y editen imágenes con el modelo que elijas, facturado por su proveedor.",
  model: "Modelo de imagen",
  modelHint: "Solo aparecen los modelos que pueden generar imágenes.",
  modelPlaceholder: "Elige un modelo",
  chooseToFinish: "Elige un modelo para terminar de activarlo.",
  noModelsTitle: "Ningún modelo conectado puede generar imágenes",
  noModelsBody: "Conecta Google Gemini, OpenAI con una clave de API u OpenRouter en «Proveedores y modelos». Los modelos que generan imágenes aparecerán entonces aquí.",
  openProviders: "Abrir «Proveedores y modelos»",
  modelUnavailable: "{model} no está disponible ahora. Elige otro modelo.",
  adminOnly: "Solo los administradores del Space pueden cambiar estos ajustes.",
  loading: "Cargando los ajustes de imágenes…",
  loadFailed: "No se pudieron cargar los ajustes de imágenes",
};

const ZH_CN: ImageCopy = {
  title: "图像",
  description: "让智能体使用你选择的模型生成和编辑图像，费用由该模型的提供商计收。",
  section: "图像生成",
  enabled: "图像",
  enabledDescription: "让智能体使用你选择的模型生成和编辑图像，费用由该模型的提供商计收。",
  model: "图像模型",
  modelHint: "这里只列出能够生成图像的模型。",
  modelPlaceholder: "选择模型",
  chooseToFinish: "选择一个模型即可完成开启。",
  noModelsTitle: "没有已连接的模型能生成图像",
  noModelsBody: "请在“提供商和模型”中连接 Google Gemini、使用 API 密钥的 OpenAI 或 OpenRouter。能输出图像的模型随后会显示在这里。",
  openProviders: "打开“提供商和模型”",
  modelUnavailable: "{model} 目前不可用，请选择其他模型。",
  adminOnly: "只有空间管理员可以更改这些设置。",
  loading: "正在加载图像设置…",
  loadFailed: "无法加载图像设置",
};

const BG: ImageCopy = {
  title: "Изображения",
  description: "Позволете на агентите да създават и редактират изображения с избран от вас модел; таксува го неговият доставчик.",
  section: "Създаване на изображения",
  enabled: "Изображения",
  enabledDescription: "Позволете на агентите да създават и редактират изображения с избран от вас модел; таксува го неговият доставчик.",
  model: "Модел за изображения",
  modelHint: "Показани са само модели, които могат да създават изображения.",
  modelPlaceholder: "Изберете модел",
  chooseToFinish: "Изберете модел, за да завършите включването.",
  noModelsTitle: "Няма свързан модел, който да създава изображения",
  noModelsBody: "Свържете Google Gemini, OpenAI с API ключ или OpenRouter в „Доставчици и модели“. Моделите, които извеждат изображения, ще се появят тук.",
  openProviders: "Отваряне на „Доставчици и модели“",
  modelUnavailable: "{model} в момента не е достъпен. Изберете друг модел.",
  adminOnly: "Само администраторите на пространството могат да променят тези настройки.",
  loading: "Зареждане на настройките за изображения…",
  loadFailed: "Настройките за изображения не можаха да се заредят",
};

const AR: ImageCopy = {
  title: "الصور",
  description: "اسمح للوكلاء بإنشاء الصور وتعديلها بنموذج تختاره، وتتم المحاسبة عليه من مزوّده.",
  section: "إنشاء الصور",
  enabled: "الصور",
  enabledDescription: "اسمح للوكلاء بإنشاء الصور وتعديلها بنموذج تختاره، وتتم المحاسبة عليه من مزوّده.",
  model: "نموذج الصور",
  modelHint: "تظهر هنا النماذج القادرة على إنشاء الصور فقط.",
  modelPlaceholder: "اختر نموذجًا",
  chooseToFinish: "اختر نموذجًا لإكمال التفعيل.",
  noModelsTitle: "لا يوجد نموذج متصل يستطيع إنشاء الصور",
  noModelsBody: "اربط Google Gemini أو OpenAI بمفتاح API أو OpenRouter في «المزودون والنماذج». ستظهر هنا بعد ذلك النماذج القادرة على إخراج الصور.",
  openProviders: "فتح «المزودون والنماذج»",
  modelUnavailable: "النموذج {model} غير متاح حاليًا. اختر نموذجًا آخر.",
  adminOnly: "يمكن لمسؤولي المساحة فقط تغيير هذه الإعدادات.",
  loading: "جارٍ تحميل إعدادات الصور…",
  loadFailed: "تعذّر تحميل إعدادات الصور",
};

const CATALOGS: Readonly<Record<string, ImageCopy>> = { en: EN, uk: UK, de: DE, fr: FR, pl: PL, "pt-BR": PT_BR, pt: PT, it: IT, es: ES, "zh-CN": ZH_CN, bg: BG, ar: AR };

export function imageCopy(locale: string): ImageCopy {
  const language = locale.split("-")[0]!.toLowerCase();
  return CATALOGS[locale] ?? CATALOGS[language] ?? (language === "zh" ? CATALOGS["zh-CN"]! : EN);
}
