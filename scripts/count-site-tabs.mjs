// Count Edge tabs by title in the tab strip (UIAutomation: the only API that sees every tab, including the ones
// the browser's session restore brought back and Browse therefore does not know).
//
// Why count and not close: Edge's UI exposes neither tab ids nor URLs, only titles and the user's tab-group
// names, so a restored hark page and the hub's own hark page are indistinguishable here. Closing by title took
// the hub's tabs down with the orphans once; it is not done again. The hub compares this count with the tabs
// Browse manages and asks the user to close the extras.
//
// --browser firefox counts the Firefox window instead (class MozillaWindowClass; BiDi never sees tabs a previous
// relay created, so a relay restart leaves the same kind of orphans there).
// usage: node count-site-tabs.mjs [--browser edge|firefox] --match "<title regex>"   -> { count, titles } | { error }
import { execFile } from 'node:child_process';
import { writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const match = args[args.indexOf('--match') + 1] || '';
const browser = args[args.indexOf('--browser') + 1] || 'edge';
if (!match) { console.error('usage: node count-site-tabs.mjs --match "<title regex>"'); process.exit(2); }
const esc = (s) => s.replace(/'/g, "''");

const ps1 = `
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$root0 = [System.Windows.Automation.AutomationElement]::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)
${browser === 'firefox' ? (
`$wins = $root0.FindAll([System.Windows.Automation.TreeScope]::Children, (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, 'MozillaWindowClass')))
if ($wins.Count -eq 0) { Write-Output '{"error":"no firefox window"}'; exit 0 }
$root = $wins | ForEach-Object { $_ } | Select-Object -First 1
$tabs = @(); foreach ($w in $wins) { $tabs += $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond) }`
) : (
`$edge = Get-Process msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $edge) { Write-Output '{"error":"no edge window"}'; exit 0 }
$root = [System.Windows.Automation.AutomationElement]::FromHandle($edge.MainWindowHandle)`
)}
if (-not $tabs) { $tabs = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond) }
$pat = '${esc(match)}'
$hit = @()
foreach ($t in $tabs) { $n = $t.Current.Name; if ($n -match $pat) { $hit += ($n -replace ' - Memory usage.*$','' -replace ' - Microsoft Edge$','') } }
@{ count = $hit.Count; titles = $hit } | ConvertTo-Json -Compress
`;
// UTF-16 with BOM: without it PowerShell reads the file as UTF-8 and every other byte becomes a NUL.
const file = join(tmpdir(), `ab-count-site-tabs-${process.pid}.ps1`);
writeFileSync(file, '\ufeff' + ps1, 'utf16le');
const out = await new Promise((ok) => {
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { windowsHide: true, timeout: 60_000 }, (err, stdout, stderr) => ok({ stdout, stderr, err: err?.message || '' }));
}).finally(() => { try { unlinkSync(file); } catch {} });
const line = out.stdout.trim().split('\n').filter((l) => l.trim().startsWith('{')).pop() || '{}';
let r;
try { r = JSON.parse(line); } catch { r = { error: (out.stderr || out.err || out.stdout).slice(0, 300) }; }
if (r.error) { console.log(JSON.stringify({ error: r.error })); process.exit(1); }
console.log(JSON.stringify({ count: r.count ?? 0, titles: r.titles ?? [] }));
