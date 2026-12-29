// Переменные, по которым хук на Windows находит git: у настоящего хоста они есть всегда. На других системах — пусто.
export const WINDOWS_ENV = Object.fromEntries(
  ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA']
    .filter((name) => process.platform === 'win32' && process.env[name])
    .map((name) => [name, process.env[name]])
);
