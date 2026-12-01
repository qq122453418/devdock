import type { RewriteRule } from './types'

export const REWRITE_PRESETS: Record<RewriteRule, { label: string; content: string }> = {
  none: { label: '无（纯静态 404）', content: 'try_files $uri $uri/ =404;' },
  thinkphp: { label: 'ThinkPHP', content: 'try_files $uri $uri/ /index.php$is_args$args;' },
  laravel: { label: 'Laravel', content: 'try_files $uri $uri/ /index.php?$query_string;' },
  wordpress: { label: 'WordPress', content: 'try_files $uri $uri/ /index.php?$args;' }
}

export function presetContent(rule: RewriteRule): string {
  return (REWRITE_PRESETS[rule] ?? REWRITE_PRESETS.none).content
}

/** 把一段 location 内部内容包成完整的 location / 块 */
export function locationBlock(content: string): string {
  const body = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `    ${line}`)
    .join('\n')
  return body ? `location / {\n${body}\n}` : ''
}

/** 模板对应的完整 location / 块，供界面一键插入 */
export function presetBlock(rule: RewriteRule): string {
  return locationBlock(presetContent(rule))
}
