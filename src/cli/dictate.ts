import { runCommand } from '../util/process.js';
import { OrbitError } from '../util/errors.js';
import { confirm, print } from './prompt.js';

const recognize = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Speech
$recognizer = New-Object System.Speech.Recognition.SpeechRecognitionEngine
try {
  $recognizer.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
  $recognizer.SetInputToDefaultAudioDevice()
  $result = $recognizer.Recognize([TimeSpan]::FromSeconds(15))
  if ($result) { [Console]::WriteLine($result.Text) }
} finally {
  $recognizer.Dispose()
}`;

/** Explicit single-utterance dictation, with review before forwarding any text. */
export async function dictate(): Promise<string | undefined> {
  if (process.platform !== 'win32') throw new OrbitError('Use your system keyboard dictation in the Orbit prompt on this platform.');
  print('Listening for one request using Windows speech recognition...');
  const result = await runCommand({command:'powershell.exe', args:['-NoProfile','-NonInteractive','-Command',recognize], timeoutMs: 60_000});
  const text = result.stdout.trim();
  if (result.code !== 0 || !text) throw new OrbitError('No speech recognized. Check your microphone and Windows speech language pack.');
  print(text);
  return await confirm('Send this text to your provider?', false) ? text : undefined;
}
