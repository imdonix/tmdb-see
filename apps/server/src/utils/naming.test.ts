import { describe, expect, test } from "bun:test";
import {
  joinSavePath,
  mediaSavePlan,
  movieFolderName,
  movieSavePath,
  seasonFolderName,
  seriesEpisodeFolderName,
  seriesFolderName,
  seriesRootSavePath,
  seriesSavePath,
} from "./naming";

describe("Jellyfin naming", () => {
  test("builds standard movie folders", () => {
    expect(movieFolderName("Fight Club", "1999")).toBe("Fight Club (1999)");
    expect(movieFolderName("Widow's Bay", "2026")).toBe("Widow's Bay (2026)");
    expect(movieSavePath("Fight Club", "1999")).toBe("Movies/Fight Club (1999)");
  });

  test("builds standard series paths", () => {
    expect(seriesFolderName("The Office", "2005")).toBe("The Office (2005)");
    expect(seasonFolderName(2)).toBe("Season 02");
    expect(seriesSavePath("The Office", "2005", 2)).toBe(
      "TV Shows/The Office (2005)/Season 02",
    );
    expect(seriesSavePath("The Office", "2005", 10)).toBe(
      "TV Shows/The Office (2005)/Season 10",
    );
    expect(seriesEpisodeFolderName("The Office", "2005", 2, 3)).toBe(
      "The Office (2005) S02E03",
    );
    expect(seriesRootSavePath("Mr. Robot", "2015")).toBe(
      "TV Shows/Mr. Robot (2015)",
    );
  });

  test("removes filesystem-hostile characters but preserves readable titles", () => {
    expect(movieFolderName("Mission: Impossible", "1996")).toBe(
      "Mission - Impossible (1996)",
    );
    expect(movieFolderName("What?", "2024")).toBe("What (2024)");
    expect(movieFolderName("Foo/Bar", "2024")).toBe("Foo Bar (2024)");
    expect(movieFolderName("  Trailing dots...  ", "2024")).toBe(
      "Trailing dots (2024)",
    );
  });

  test("only prepends the base when configured", () => {
    expect(joinSavePath("", "Movies/Film (2020)")).toBe("");
    expect(joinSavePath("/downloads/", "Movies/Film (2020)")).toBe(
      "/downloads/Movies/Film (2020)",
    );
  });
});

describe("library save plans", () => {
  test("maps a movie to its own folder", () => {
    expect(
      mediaSavePlan({ type: "movie", tmdbId: 550, title: "Fight Club", year: "1999" }),
    ).toEqual({ relativePath: "Movies/Fight Club (1999)" });
  });

  test("maps a season pack to the season folder", () => {
    expect(
      mediaSavePlan({ type: "tv", tmdbId: 2316, title: "The Office", year: "2005", season: 2 }),
    ).toEqual({ relativePath: "TV Shows/The Office (2005)/Season 02" });
  });

  test("puts a single episode in its own folder inside the season", () => {
    expect(
      mediaSavePlan({
        type: "tv",
        tmdbId: 2316,
        title: "The Office",
        year: "2005",
        season: 2,
        episode: 3,
      }),
    ).toEqual({
      relativePath: "TV Shows/The Office (2005)/Season 02",
      rename: "The Office (2005) S02E03",
    });
  });

  test("keeps multi-season packs at the series root when no season is chosen", () => {
    expect(
      mediaSavePlan({ type: "tv", tmdbId: 60574, title: "Mr. Robot", year: "2015" }),
    ).toEqual({ relativePath: "TV Shows/Mr. Robot (2015)" });
  });

  test("ignores invalid season and episode numbers", () => {
    expect(
      mediaSavePlan({ type: "tv", tmdbId: 1, title: "Show", year: "2020", season: 0, episode: Number.NaN }),
    ).toEqual({ relativePath: "TV Shows/Show (2020)" });
  });

  test("sanitizes titles for the filesystem", () => {
    expect(mediaSavePlan({ type: "movie", tmdbId: 1, title: "Foo/Bar", year: " 2024 " })).toEqual({
      relativePath: "Movies/Foo Bar (2024)",
    });
  });
});
