import type { ModelHub } from './config'

/**
 * GenieX 0.12.0 (#1684) accepts only `org/repo[:quant]` (and `docker.io/…` references): a pasted Hugging Face,
 * ModelScope or Docker Hub URL is now rejected by `geniex pull`. Studio takes the URL anyway and turns it into the
 * repository id plus the hub it came from, so pasting from the browser keeps working on every CLI.
 *
 * Returns the input trimmed and unchanged when it is not a recognised hub URL.
 */
export function normalizeRepoInput(input: string): { repo: string; hub: ModelHub | null } {
  const raw = input.trim()
  const url = raw.match(/^(?:https?:\/\/)?(?:www\.)?(huggingface\.co|hf\.co|modelscope\.cn\/models|hub\.docker\.com\/r)\/([^?#]+)/i)
  if (!url) return { repo: raw, hub: null }
  const host = url[1].toLowerCase()
  const segments = url[2].split('/').filter(Boolean)
  // Hugging Face / ModelScope: owner/name, then optional /tree/main, /blob/…, /resolve/…, /files …
  // Docker Hub: /r/owner/name[/tags]
  const repo = segments.slice(0, 2).join('/')
  if (segments.length < 2) return { repo: raw, hub: null }
  const hub: ModelHub = host.startsWith('modelscope') ? 'modelscope' : host.startsWith('hub.docker') ? 'docker' : 'hf'
  return { repo, hub }
}
