// Список виджетов (вкладок) — для реестра и окна настроек, без зависимостей от GNOME Shell.
export const WIDGETS = [
    {id: 'media', short: 'Музыка', title: 'Музыка и видео', subtitle: 'Плеер для любого приложения: обложка, прогресс, управление, выбор устройства', icon: 'audio-x-generic-symbolic'},
    {id: 'lyrics', short: 'Текст', title: 'Текст песни', subtitle: 'Синхронный текст рядом с плеером (с lrclib.net: уходят название трека и исполнитель). Включается вручную', icon: 'format-justify-left-symbolic', optIn: true},
    {id: 'calendar', short: 'Календарь', title: 'Календарь', subtitle: 'Ближайшие события и сетка месяца', icon: 'x-office-calendar-symbolic'},
    {id: 'weather', short: 'Погода', title: 'Погода', subtitle: 'Сейчас и по часам, из приложения «Погода»', icon: 'weather-few-clouds-symbolic'},
    {id: 'audio', short: 'Звук', title: 'Звук', subtitle: 'Устройства вывода и громкость отдельно для каждого приложения', icon: 'audio-speakers-symbolic'},
    {id: 'shelf', short: 'Полка', title: 'Полка файлов', subtitle: 'Скопированные или перетащенные на каплю файлы', icon: 'folder-symbolic'},
    {id: 'clipboard', short: 'Буфер', title: 'Буфер обмена', subtitle: 'Последние записи из Clipboard History', icon: 'edit-paste-symbolic'},
    {id: 'notes', short: 'Заметки', title: 'Заметки', subtitle: 'Быстрый блокнот, сохраняется сам', icon: 'document-edit-symbolic'},
    {id: 'pomodoro', short: 'Pomodoro', title: 'Таймер Pomodoro', subtitle: 'Фокус и перерывы, обратный отсчёт прямо в капле', icon: 'alarm-symbolic'},
    {id: 'awake', short: 'Не спать', title: 'Не засыпать', subtitle: 'Экран не гаснет и компьютер не засыпает, пока идёт таймер', icon: 'video-display-symbolic'},
    {id: 'system', short: 'Система', title: 'Система', subtitle: 'Процессор, память, диск, батарея, сеть', icon: 'computer-symbolic'},
];
