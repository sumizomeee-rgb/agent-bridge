import { clipHistoryText } from './group-history.js';

// 飞书有时只返回卡片标题、升级提示和装饰插图。插图不能当作原卡图片交付。
const upgradeNotice = /^(?:请升级(?:至最新版本)?(?:飞书)?客户端[，,]?\s*以查看(?:此消息|内容)|upgrade to the latest app version to view the content)[。.!！]?$/i;

export function readFeishuCard(content: unknown) {
  if (typeof content === 'string') {
    try { content = JSON.parse(content); } catch { content = null; }
  }
  const parts: string[] = [], images = new Set<string>();
  let visited = 0, truncated = false;
  const visit = (value: unknown, depth: number): void => {
    if (value == null) return;
    if (depth > 12 || ++visited > 500) { truncated = true; return; }
    if (typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const child of value) {
        if (visited >= 500) { truncated = true; break; }
        visit(child, depth + 1);
      }
      return;
    }
    const node = value as Record<string, unknown>;
    if (node.tag === 'img' || node.tag === 'image') {
      const key = node.image_key ?? node.img_key;
      if (typeof key === 'string' && key.trim()) images.add(key.trim());
      else truncated = true;
    }
    for (const field of ['title', 'header', 'body', 'elements', 'fields', 'columns', 'text', 'content']) {
      const child = node[field];
      if (typeof child === 'string') {
        if (child.trim() && (field === 'title' || field === 'text' || field === 'content')) parts.push(child.trim());
      } else visit(child, depth + 1);
    }
  };
  visit(content, 0);
  const title = content && typeof content === 'object' && 'title' in content ? content.title : undefined;
  const body = typeof title === 'string' && title.trim() ? parts.slice(1) : parts;
  if (body.length === 1 && upgradeNotice.test(body[0]!)) {
    images.clear();
    parts.push('[飞书仅返回升级提示，原卡内容不可见]');
    truncated = true;
  }
  if (!parts.length && !images.size) { parts.push('[飞书未提供可读卡片内容]'); truncated = true; }
  const full = parts.join('\n'), text = clipHistoryText(full, 64 * 1024);
  return { text, imageKeys: [...images], truncated: truncated || full !== text };
}
