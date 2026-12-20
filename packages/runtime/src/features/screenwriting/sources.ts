import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm, stat, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { promisify } from 'node:util';
import { PlatformError, SCREENWRITING_FILE_LIMIT, SCREENWRITING_TEXT_LIMIT } from '@acp/contract';

export async function parseWritingFile(name: string, bytes: Buffer): Promise<string> {
  if (!bytes.length || bytes.length > SCREENWRITING_FILE_LIMIT) throw new PlatformError('VALIDATION_FAILED', '编剧文件须为非空且不超过20MB', '缩小文件后重新导入。', 422);
  const extension = extname(name).toLowerCase();
  let text: string;
  if (['.txt', '.md', '.markdown'].includes(extension)) {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new PlatformError('VALIDATION_FAILED', '文字文件不是有效UTF-8编码', '将原文件另存为UTF-8后导入；原件不修改。', 422); }
  }
  else if (['.docx', '.pdf'].includes(extension)) {
    const dir = await mkdtemp(join(tmpdir(), 'acp-writing-'));
    try {
      const input = join(dir, 'source' + extension), output = join(dir, 'text.txt');
      await writeFile(input, bytes);
      // pythonw keeps the Windows parser and its native children console-free.
      const pythonInstalled = join(process.env.LOCALAPPDATA ?? join(process.env.USERPROFILE ?? '', 'AppData/Local'), 'Programs/Python/Python312/pythonw.exe');
      const python = process.platform === 'win32' ? await access(pythonInstalled).then(() => pythonInstalled, () => 'pythonw.exe') : 'python3';
      if (extension === '.pdf') {
        const installed = join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git/mingw64/bin/pdftotext.exe');
        const command = process.platform === 'win32' && await access(installed).then(() => true, () => false) ? installed : 'pdftotext';
        const args = ['-enc', 'UTF-8', input, output];
        await promisify(execFile)(process.platform === 'win32' ? python : command, process.platform === 'win32'
          ? ['-c', 'import subprocess,sys;sys.exit(subprocess.run(sys.argv[1:],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,creationflags=subprocess.CREATE_NO_WINDOW).returncode)', command, ...args] : args,
          { windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024 });
      }
      else {
        const code = 'import sys,zipfile,xml.etree.ElementTree as E\nz=zipfile.ZipFile(sys.argv[1]);i=z.getinfo("word/document.xml")\nif i.file_size>4000000: raise ValueError("document too large")\nr=E.fromstring(z.read(i));n={"w":"http://schemas.openxmlformats.org/wordprocessingml/2006/main"}\ns="\\n".join("".join(p.itertext()) for p in r.findall(".//w:p",n))\nopen(sys.argv[2],"w",encoding="utf-8").write(s)';
        await promisify(execFile)(python, ['-c', code, input, output], { windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024 });
      }
      if ((await stat(output)).size > SCREENWRITING_TEXT_LIMIT * 4) throw Error('parsed text too large');
      text = await readFile(output, 'utf8');
    } catch {
      throw new PlatformError('ADAPTER_UNAVAILABLE', '文档解析失败，原文件已保留', '核对DOCX解析用Python及PDF解析用pdftotext；扫描PDF请先转成可选中文字。也可导入TXT或Markdown。', 503);
    } finally { await rm(dir, { recursive: true, force: true }); }
  } else throw new PlatformError('VALIDATION_FAILED', '支持TXT、Markdown、DOCX和PDF编剧资料', '选择受支持的文档，不能只修改文件扩展名。', 422);
  text = text.replace(/^\uFEFF/, '').trim();
  if (!text || text.length > SCREENWRITING_TEXT_LIMIT || text.includes('\0')) throw new PlatformError('VALIDATION_FAILED', '文档无可读正文、含无效字符或超过10万字', '核对解析预览，按章节拆分导入；不截断原文。', 422);
  return text;
}
