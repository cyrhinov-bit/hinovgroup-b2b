import { UpdaterConfig } from './UpdaterTypes.js';
import { app } from 'electron';
import fs from 'fs';
import path from 'path';

export class UpdateConfiguration {
  private static config: UpdaterConfig = {
    autoCheck: true,
    autoDownload: true,
    channel: 'stable'
  };

  private static getFilePath(): string {
    return path.join(app.getPath('userData'), 'updater-config.json');
  }

  private static load(): void {
    try {
      const filePath = this.getFilePath();
      if (!fs.existsSync(filePath)) return;
      const saved = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<UpdaterConfig>;
      if (typeof saved.autoCheck === 'boolean') this.config.autoCheck = saved.autoCheck;
      if (typeof saved.autoDownload === 'boolean') this.config.autoDownload = saved.autoDownload;
      if (saved.channel === 'stable' || saved.channel === 'beta' || saved.channel === 'alpha') {
        this.config.channel = saved.channel;
      }
    } catch {
      this.config = {
        autoCheck: true,
        autoDownload: true,
        channel: 'stable'
      };
    }
  }

  static getConfig(): UpdaterConfig {
    this.load();
    return { ...this.config };
  }
  static setConfig(c: Partial<UpdaterConfig>): void {
    this.load();
    this.config = { ...this.config, ...c };
    try {
      fs.mkdirSync(path.dirname(this.getFilePath()), { recursive: true });
      fs.writeFileSync(this.getFilePath(), JSON.stringify(this.config, null, 2), 'utf-8');
    } catch {
      // La configuration reste utilisable pour la session courante.
    }
  }
}
