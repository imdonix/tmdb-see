import type { MediaTarget } from "./types";

export const MOVIE_LIBRARY_FOLDER = "Movies";
export const SERIES_LIBRARY_FOLDER = "TV Shows";

const ILLEGAL_CHARACTERS = /[<>"/\\|?*\u0000-\u001f]/g;

/**
 * Normalize a title for Jellyfin. Jellyfin recommends "Name (Year)" folders
 * with spaces preserved. Only filesystem-hostile characters are removed.
 */
export function sanitizeJellyfinName(name: string): string {
  const cleaned = name
    .normalize("NFC")
    .replace(/:/g, " - ")
    .replace(ILLEGAL_CHARACTERS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[. ]+|[. ]+$/g, "");
  return cleaned || "Unknown";
}

export function movieFolderName(name: string, year: string): string {
  const title = sanitizeJellyfinName(name);
  return year ? `${title} (${year})` : title;
}

export function movieSavePath(name: string, year: string): string {
  return `${MOVIE_LIBRARY_FOLDER}/${movieFolderName(name, year)}`;
}

export function seriesFolderName(name: string, year: string): string {
  const title = sanitizeJellyfinName(name);
  return year ? `${title} (${year})` : title;
}

export function seasonFolderName(season: number): string {
  return `Season ${String(Math.max(0, Math.trunc(season))).padStart(2, "0")}`;
}

export function seriesSavePath(name: string, year: string, season: number): string {
  return `${SERIES_LIBRARY_FOLDER}/${seriesFolderName(name, year)}/${seasonFolderName(season)}`;
}

/**
 * Series root. Multi-season packs keep their own season structure, so they are
 * not flattened into a single season folder.
 */
export function seriesRootSavePath(name: string, year: string): string {
  return `${SERIES_LIBRARY_FOLDER}/${seriesFolderName(name, year)}`;
}

/**
 * A per-episode folder inside the season directory. Jellyfin supports an
 * episode folder containing one or more versions of that episode, and this
 * keeps separate torrents from overwriting shared sample/subtitle names.
 */
export function seriesEpisodeFolderName(
  name: string,
  year: string,
  season: number,
  episode: number,
): string {
  return `${seriesFolderName(name, year)} S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
}

export function joinSavePath(base: string, relative: string): string {
  if (!base) return "";
  const cleanBase = base.replace(/\/+$/, "");
  return relative ? `${cleanBase}/${relative}` : cleanBase;
}

export interface MediaSavePlan {
  /** Jellyfin-style path relative to the qBittorrent base save path. */
  relativePath: string;
  /**
   * Folder name for a single episode. A season pack or a movie is flattened
   * into its target folder instead, so no rename is needed.
   */
  rename?: string;
}

function positiveInt(value?: number): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const rounded = Math.trunc(value);
  return rounded > 0 ? rounded : undefined;
}

/**
 * Maps a movie or series target to the folder layout Jellyfin expects:
 * `Movies/Title (Year)` and `TV Shows/Title (Year)/Season 01`, with a single
 * episode getting its own folder inside the season.
 */
export function mediaSavePlan(target: MediaTarget): MediaSavePlan {
  const year = target.year?.trim() ?? "";
  if (target.type === "movie") {
    return { relativePath: movieSavePath(target.title, year) };
  }
  const season = positiveInt(target.season);
  const episode = positiveInt(target.episode);
  if (season === undefined) {
    return { relativePath: seriesRootSavePath(target.title, year) };
  }
  const relativePath = seriesSavePath(target.title, year, season);
  const rename =
    episode === undefined ? undefined : seriesEpisodeFolderName(target.title, year, season, episode);
  return rename ? { relativePath, rename } : { relativePath };
}
