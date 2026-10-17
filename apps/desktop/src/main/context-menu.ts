import { Menu, clipboard, shell, type BrowserWindow, type MenuItemConstructorOptions } from 'electron';

type Language = 'ar' | 'en';

const LABELS = {
  undo: { en: 'Undo', ar: 'تراجع' },
  redo: { en: 'Redo', ar: 'إعادة' },
  cut: { en: 'Cut', ar: 'قص' },
  copy: { en: 'Copy', ar: 'نسخ' },
  paste: { en: 'Paste', ar: 'لصق' },
  selectAll: { en: 'Select all', ar: 'تحديد الكل' },
  copyImage: { en: 'Copy image', ar: 'نسخ الصورة' },
  copyLink: { en: 'Copy link', ar: 'نسخ الرابط' },
  openLink: { en: 'Open link in browser', ar: 'فتح الرابط في المتصفح' },
} as const;

/**
 * Right-click menu (Electron shows none by default): edit actions in text fields, copy for selected text,
 * copy for images, and copy/open for links — labelled in the app's current language.
 */
export function attachContextMenu(window: BrowserWindow, language: () => Language): void {
  window.webContents.on('context-menu', (_event, params) => {
    const lang = language();
    const label = (key: keyof typeof LABELS) => LABELS[key][lang];
    const { editFlags, isEditable, selectionText, linkURL, mediaType, x, y } = params;
    const items: MenuItemConstructorOptions[] = [];

    if (isEditable) {
      items.push(
        { label: label('undo'), role: 'undo', enabled: editFlags.canUndo },
        { label: label('redo'), role: 'redo', enabled: editFlags.canRedo },
        { type: 'separator' },
        { label: label('cut'), role: 'cut', enabled: editFlags.canCut },
        { label: label('copy'), role: 'copy', enabled: editFlags.canCopy },
        { label: label('paste'), role: 'paste', enabled: editFlags.canPaste },
        { type: 'separator' },
        { label: label('selectAll'), role: 'selectAll', enabled: editFlags.canSelectAll },
      );
    } else if (selectionText.trim()) {
      items.push({ label: label('copy'), role: 'copy' });
    }

    if (mediaType === 'image') {
      if (items.length) items.push({ type: 'separator' });
      items.push({ label: label('copyImage'), click: () => window.webContents.copyImageAt(x, y) });
    }

    if (/^https?:\/\//i.test(linkURL)) {
      if (items.length) items.push({ type: 'separator' });
      items.push(
        { label: label('copyLink'), click: () => clipboard.writeText(linkURL) },
        { label: label('openLink'), click: () => void shell.openExternal(linkURL) },
      );
    }

    if (!items.length) items.push({ label: label('selectAll'), role: 'selectAll' });
    Menu.buildFromTemplate(items).popup({ window });
  });
}
