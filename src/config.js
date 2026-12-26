// Все настройки поиска в одном месте.

// Росток, один человек. Персональный порог Bruttokalt хранится отдельно в SearchHub.
export const SEARCH = {
  bruttokaltLimit: 481.8,
  discoveryMax: 650, // только запрос выдачи Kleinanzeigen, не критерий одобрения
  moveBefore: '2027-03-01',
  requireNoWbs: true,
  minRooms: 1,
  maxRooms: 2,
  preferredMinArea: 30,
  preferredMaxArea: 55,
};

// Евро за м² в год. Городская таблица KdU от 01.01.2024, нагрев воды.
export const HEATING = {
  Fernwärme: { central: 21, local: 17.5 },
  Erdgas: { central: 30.4, local: 26.9 },
  Heizöl: { central: 28.8, local: 25.3 },
};

// Приоритет — только для порядка и пометки ⭐ в сообщениях, на отбор не влияет.
export const PRIORITY_DISTRICTS = [
  'Reutershagen',
  'Evershagen',
  'Hansaviertel',
  'Südstadt',
  'Brinckmansdorf',
  'Gartenstadt',
  'Stadtweide',
  'Stadtmitte',
];
export const PRIORITY_ROOMS = 2;

// Почтовые индексы города Росток. Kleinanzeigen добавляет объявления из пригородов (Bützow и т.п.);
// ищем в городе Росток, где действуют нормативы Hanse-Jobcenter Rostock.
export const ROSTOCK_ZIPS = [
  '18055',
  '18057',
  '18059',
  '18069',
  '18106',
  '18107',
  '18109',
  '18119',
  '18146',
  '18147',
];

// Не квартиры в аренду: жильё для монтажников, обмен квартир, комнаты в WG и т.п.
export const BLACKLIST = [
  'Monteur',
  'Tauschwohnung',
  'Tauschangebot',
  'Wohnungstausch',
  'WG-Zimmer',
  'WG Zimmer',
  'Zimmer in WG',
  'Wohngemeinschaft',
  'Mitbewohner',
  'nur für Senioren',
  'Seniorenwohnung',
  'Ferienwohnung',
  'Zwischenmiete',
  'Kurzzeitmiete',
  'Möbliertes Zimmer',
  'Zum Tausch steht',
  'Anfragenstop',
  'Anfragestopp',
  'Studentenwohnheim',
  'nur für Studenten',
  'nur für Studierende',
  'ambulant betreut',
  'betreutes Wohnen',
  'Servicewohnen',
  'Pflegeheim',
  'Pflegeplatz',
  'Wohnen auf Zeit',
  'für einen Monat',
  'Eventraum',
];

// Признаки возможного мошенничества.
export const SCAM_WORDS = [
  'Vorkasse',
  'Western Union',
  'MoneyGram',
  'Kaution vorab',
  'Schlüssel per Post',
  'Schlüsselübergabe per Post',
  'Airbnb',
  'im Ausland',
  'WhatsApp',
];
export const SCAM_MIN_PRICE_PER_SQM = 5; // € Kaltmiete за м², ниже — подозрительно для Ростока

// Сколько часов источник может отдавать 0 объявлений, прежде чем считать это сбоем.
export const ZERO_RESULTS_ALERT_HOURS = 3;

// Ежедневный отчёт (время Берлина).
export const DAILY_REPORT_HOUR = 21;
