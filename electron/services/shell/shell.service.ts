import { shell } from 'electron';

export class ShellService {
  static async openExternal(url: string): Promise<void> {
    const parsedUrl = new URL(url);
    if (!['http:', 'https:', 'mailto:', 'tel:'].includes(parsedUrl.protocol)) {
      throw new Error('Protocol externe non autorise');
    }
    await shell.openExternal(parsedUrl.toString());
  }
  static showItemInFolder(fullPath: string): void { shell.showItemInFolder(fullPath); }
}
