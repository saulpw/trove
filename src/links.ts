// Link data model and link sources

export interface Link {
  url: string;
  added: string;
  title?: string;
  tags?: string;
  notes?: string;
  thumbnail?: string;
  duration?: string;
  channel?: string;
  via?: string;
  sources?: string[];
  score?: number;
}

export type LinkSource = () => Promise<Link[]>;

export const parseTags = (tags: string | undefined): string[] => tags ? tags.split(' ').filter(t => t) : [];

// Prepend https:// to bare hosts; leave other schemes alone
export const normalizeUrl = (url: string): string => {
  if (url && !url.includes('://') && !/^(mailto|tel|sms|magnet|data):/i.test(url)) {
    return 'https://' + url;
  }
  return url;
};

export function parseLinksJsonl(text: string): Link[] {
  return text.trim().split('\n').filter(line => line).map(line => {
    const link: Link = JSON.parse(line);
    link.url = normalizeUrl(link.url);
    return link;
  });
}

export const jsonlSource = (path: string): LinkSource => async () => parseLinksJsonl(await (await fetch(path)).text());
