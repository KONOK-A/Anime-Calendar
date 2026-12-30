export type Timezone = 'Asia/Shanghai' | 'Asia/Tokyo';
export interface Platform { name: string; url: string; regions: string[] }
export interface AiringRule { anchor: string | null; frequency: 'once' | 'daily' | 'weekly' | 'unsupported' | 'unknown'; raw: string; end: string | null }
export type ReleaseKind = 'regular' | 'member-advance';
export interface CandidateExclusion { sourceUrl: string; broadcast?: string }
export interface NetworkAiring { platform: string; regions: string[]; begin: string; rule: AiringRule; sourceUrl: string; rules?: AiringRule[]; note?: string; releaseKind?: ReleaseKind }
export type AnimeType = 'tv' | 'web' | 'movie' | 'ova';
export interface Anime {
  adaptation?: import('./adaptation.js').Adaptation | null;
  reviewedEpisodes?: number | null;
  releaseEpisodes?: number;
  onlineFilm?: boolean;
  releaseRegion?: 'JP';
  filmarksUrl?: string;
  /** Japan calendar month/day; null means an announced break without a return date. */
  resumeDate?: string | null;
  resumeAt?: string;
  id: string; bangumiId: number | null; title: string; originalTitle: string; aliases: string[];
  type: AnimeType; edition?: 'oad' | 'special'; begin: string; season: string; officialSite: string | null; externalIds?: { mal?: number; aniList?: number };
  platforms: Platform[]; rule: AiringRule; broadcastRule: AiringRule; networkAiring?: NetworkAiring; sourceUrl: string; scheduleNote?: string; scheduleSource?: string;
}
export interface EventOverride { basis?: 'estimated'; animeId: string; originalAt?: string; at: string; status: 'scheduled' | 'cancelled'; sourceUrl: string; note?: string; releaseKind?: ReleaseKind }
export interface RuleOverride { animeId: string; broadcast?: string; broadcasts?: string[]; begin?: string; end?: string; resumeDate?: string | null; resumeAt?: string; catalogBegin?: string; dateOnly?: boolean; kind?: 'network' | 'broadcast'; platform?: string; regions?: string[]; sourceUrl: string; note: string; releaseKind?: ReleaseKind; candidateExclusions?: CandidateExclusion[] }
export interface Overrides { version: 1; active: { animeId: string; active: boolean; sourceUrl: string }[]; events: EventOverride[]; rules?: RuleOverride[]; platforms?: (Platform & { animeId: string })[] }
export interface CatalogBase { items: Anime[]; warnings: string[] }
export interface CatalogSnapshot extends CatalogBase {
  schemaVersion: 1; schedulePolicy?: 'streaming'; streamingAccessPolicy?: 'exclude-member-advance-v1'; activeIds: string[]; fetchedAt: { catalog: string | null; calendar: string | null }; overrides: Overrides;
}
export interface AiringEvent { animeId: string; at: string; basis: 'estimated' | 'source' | 'official'; status: 'scheduled' | 'cancelled'; sourceUrl: string; note?: string }
export interface AnimeRating { score: number; total: number; rank: number | null; archiveUntil?: number }
export interface SeasonRatingEntry { id: string; rating: AnimeRating | null; summary?: import('./scores.js').RatingSummary; fetchedAt: string | null; error: string | null }
export interface SeasonRatings {
  schemaVersion: 1; scope: { type: 'ratings'; key: string; season: string }; ids: string[];
  entries: SeasonRatingEntry[]; total: number; processed: number; status: 'loading' | 'ready' | 'partial'; updatedAt: string | null;
}
export interface SpecialEpisode { episodeId: number; title: string; sourceUrl: string }
export interface AnimeDetail extends Anime { duration?: string; mainlandRelease?: { date: string; sourceUrl: string }; specials?: SpecialEpisode[]; summary: string; image: string | null; imageVariants?: { thumb: string | null; card: string | null; hero: string | null }; episodes: number | null; tags: string[]; staff: StaffCredit[]; rating: AnimeRating | null; detailFetchedAt: string | null; detailError: string | null; detailFetchFailed?: boolean; revalidating?: boolean }
export interface SourceState { fetchedAt: string | null; error: string | null; revalidating?: boolean }
export interface StaffCredit {
  role: string;
  names: string[];
  /** Bangumi person IDs aligned with names when known. */
  personIds?: (number | null)[];
  links?: (import('./discovery.js').Suggestion | null)[];
}
export interface CastCredit { linked?: boolean; id: number; name: string; originalName?: string; relation: '主角' | '配角'; actors: { id: number; name: string; label?: string; linked?: boolean }[] }
export interface SeriesItem extends Pick<Anime, 'id' | 'title' | 'season' | 'type' | 'edition'> {
  relation?: '前传' | '续集' | '总集篇' | '本篇' | '番外' | '另一版本' | '衍生';
}
export interface AnimeCredits { series?: SeriesItem[]; tags?: import('./discovery.js').DiscoveryTag[]; staff: StaffCredit[]; cast: CastCredit[]; sources: { staff: SourceState; cast: SourceState }; revalidating?: boolean }
export interface CharacterName { id: number; name: string; originalName: string }
export interface CharacterNames { names: CharacterName[]; error: string | null; revalidating?: boolean }
export interface AppStatus { appId: 'anime-calendar'; version: '1.0.0'; refreshing: boolean; hasCatalog: boolean; sources: { catalog: SourceState; calendar: SourceState }; warnings: string[] }
export type CatalogScope =
  | { type: 'weekly'; key: string; week: string; timezone: Timezone; season: string }
  | { type: 'season'; key: string; season: string }
  | { type: 'items'; key: string; ids: string[] };
export interface CatalogView {
  schemaVersion: 1; scope: CatalogScope; revision: string; status: AppStatus;
  seasons: { season: string; total: number }[]; catalog: CatalogSnapshot | null; missingIds?: string[];
  ratingVersion?: 1;
  cardRatings?: Record<string, import('./scores.js').CardRating>;
}
