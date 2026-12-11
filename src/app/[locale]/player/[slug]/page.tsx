import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { setRequestLocale, getTranslations } from 'next-intl/server';
import { getAllThreads } from '@/lib/data';
import { getPlayer, PLAYERS, threadsOf, hubEligible, hasMlbStats, hasMinorStats } from '@/lib/players';
import { getPlayerSeason, getPlayersSnapshot, seasonYear, asOfIso } from '@/lib/playerStats';
import { getGamelog } from '@/lib/gamelog';
import { etToJst } from '@/lib/gamelogStats';
import { getWarRace, warRank } from '@/lib/warRace';
import { getPitchArsenal } from '@/lib/pitchArsenal';
import { pickHero, playerShareText } from '@/lib/playerHero';
import { playerLede } from '@/lib/playerLede';
import { buildFeed, feedKey } from '@/lib/feed';
import {
  getStoveLeague,
  getStoveStats,
  getJpStove,
  stoveActive,
  rowStatus,
  worldSeriesEnd,
  buildPlayerStoveFaq,
  ROUTE_LABEL,
} from '@/lib/stoveLeague';
import FaqList from '@/components/FaqList';
import PostingWatch from '@/components/PostingWatch';
import { fmtDate } from '@/lib/format';
import FeedCard from '@/components/FeedCard';
import ShareButtons from '@/components/ShareButtons';
import PlayerHero from '@/components/player/PlayerHero';
import PlayerMarquee from '@/components/player/PlayerMarquee';
import PlayerDetail from '@/components/player/PlayerDetail';
import MinorSeason from '@/components/player/MinorSeason';
import GamelogAnalysis from '@/components/player/GamelogAnalysis';
import MakeCardButton from '@/components/player/MakeCardButton';
import WarRace from '@/components/player/WarRace';
import PitchArsenal from '@/components/player/PitchArsenal';
import PlayerStickyBar from '@/components/player/PlayerStickyBar';
import Breadcrumbs from '@/components/Breadcrumbs';
import SectionHeading from '@/components/SectionHeading';
import Chevron from '@/components/Chevron';
import type { RankLabels } from '@/components/RankBadges';
import { Link } from '@/lib/navigation';
import { absoluteUrl, localeAlternates } from '@/lib/site';
import { locales, type Locale } from '@/lib/i18n';

export const dynamicParams = false;

export async function generateStaticParams() {
  const [all, snap] = await Promise.all([getAllThreads(), getPlayersSnapshot()]);
  // 記事がある or MLBの今季成績がある選手のハブを作る（成績つきなら薄くない＝松井・千賀のように
  // 記事がまだ無い現役選手にも成績ハブを用意する）。AAA等(league=null)は対象外。
  const withHub = PLAYERS.filter((p) => hubEligible(p, all, snap.players[String(p.mlbId)]));
  return locales.flatMap((locale) => withHub.map((p) => ({ locale, slug: p.slug })));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: Locale; slug: string }>;
}): Promise<Metadata> {
  const { locale, slug } = await params;
  const player = getPlayer(slug);
  if (!player) return {};
  const [snap, season] = await Promise.all([getPlayersSnapshot(), getPlayerSeason(player.mlbId)]);
  const year = seasonYear(snap);
  const en = locale === 'en';
  // シェア文の今季主要数値（JP整形）は ja の description にだけ使う（英語ページに和文を混ぜない）。
  const statLine = !en && season ? playerShareText(player.nameJa, season, pickHero(season)).split('｜')[1] : '';
  // 現地での通称（PCA 等）。本名でなくイニシャルで呼ばれる選手を『PCA 成績』のような愛称クエリでも拾う。
  const nick = player.nicknames?.length ? player.nicknames.join('・') : '';
  // 年号＋最重要KW「成績」を前方に（成績検索の定番『{選手} 成績 2026』に当てる）。英名は description 側へ。
  const title = en
    ? `${player.nameEn}${nick ? ` (${nick})` : ''} — ${year} Stats & Fan Reactions`
    : `${player.nameJa}${nick ? `（${nick}）` : ''} ${year}年 成績・現地の評判`;
  const teamCtx = season?.team ? `${season.team}・` : '';
  // オフ（ストーブリーグの期間）は、FA・オプトアウトを抱える選手だけ title を去就の語に寄せる。
  // 11〜2月の検索は「{選手} FA」「{選手} 移籍先」に移る一方、「成績」も残るので両方を前に出す。
  const stove = await stoveMeta(slug, player.mlbId, en);
  if (stove) {
    const t = en
      ? `${player.nameEn} ${stove.en} & ${year} Stats`
      : `${player.nameJa} ${stove.ja}と${year}年成績`;
    const d = en ? stove.headline.en : `${stove.headline.ja}${statLine ? `${year}年は${statLine}。` : ''}`;
    return {
      title: t,
      description: d,
      alternates: localeAlternates(locale, `/player/${slug}`),
      openGraph: { title: t, description: d, type: 'profile', url: absoluteUrl(locale, `/player/${slug}`) },
      twitter: { card: 'summary_large_image', title: t, description: d },
    };
  }
  const description = en
    ? `${player.nameEn}'s ${year} MLB season stats${season?.team ? ` (${season.team})` : ''} and what overseas fans are saying — Japanese digests of reactions from abroad.${nick ? ` Also known as ${nick}.` : ''}`
    : `${player.nameJa}（${player.nameEn}${nick ? `・現地での愛称は${nick}` : ''}）の${year}年MLB成績${statLine ? `（${statLine}）` : `（${teamCtx}打率・本塁打・防御率・WAR ほか）`}と、海外の反応まとめ記事を一覧。${snap.asOf ? `${snap.asOf}時点。` : ''}`;
  return {
    title,
    description,
    alternates: localeAlternates(locale, `/player/${slug}`),
    // 選手別の OG/Twitter カード。画像は同階層の opengraph-image が自動で差し込む。
    openGraph: { title, description, type: 'profile', url: absoluteUrl(locale, `/player/${slug}`) },
    twitter: { card: 'summary_large_image', title, description },
  };
}

/**
 * オフの title の語。決着（契約・残留）したら「◯◯と契約」、未決なら道筋（FA／オプトアウト）。
 * ストーブリーグの期間（stove-league.json の activeUntil）を過ぎたら null＝通常の「成績」title に戻る。
 */
async function stoveMeta(slug: string, mlbId: number, en: boolean) {
  const [cat, jp] = await Promise.all([getStoveLeague(), getJpStove(slug)]);
  if (!cat || !jp || !stoveActive(cat)) return null;
  const s = (await getStoveStats()).players[String(mlbId)];
  const st = rowStatus(jp.route, jp.outcome, s);
  if (st.done && st.team) {
    return {
      // 残留は「◯◯と残留」と言わない（「アストロズ残留・契約内容」）。
      ja: jp.outcome?.kind === 'stayed' ? `${st.team.ja}残留・契約内容` : `${st.team.ja}と${st.label.ja}・契約内容`,
      en: `${st.label.en} with ${st.team.en}`,
      headline: jp.headline,
    };
  }
  if (jp.route === 'opt-out') return { ja: 'オプトアウトの最新情報', en: 'Opt-Out Decision', headline: jp.headline };
  // 入力候補は「鈴木誠也 移籍／契約／fa」の3語＝3つとも題に入れる（2026-11-10 採取）。
  return { ja: 'FA・移籍先・契約の最新情報', en: 'Free Agency Tracker', headline: jp.headline };
}

export default async function PlayerHubPage({
  params,
}: {
  params: Promise<{ locale: Locale; slug: string }>;
}) {
  const { locale, slug } = await params;
  setRequestLocale(locale);
  const player = getPlayer(slug);
  if (!player) notFound();
  const t = await getTranslations();

  const all = await getAllThreads();
  const [season, snap, gamelog, warRace, arsenal, stoveCat, stove, stoveStats] = await Promise.all([
    getPlayerSeason(player.mlbId),
    getPlayersSnapshot(),
    getGamelog(player.mlbId), // 試合別ログがある選手だけ「徹底分析」セクションを出す（今は大谷）
    getWarRace(), // WARレース（大谷＋ライバル）。focus がレースに居る時だけ出す。
    getPitchArsenal(player.mlbId), // 球種別 徹底分析（投手のみ）。データがある投手だけ出す。
    getStoveLeague(),
    getJpStove(slug), // 今オフの去就（FA・オプトアウト）。ストーブリーグに載る日本人だけ。
    getStoveStats(),
  ]);

  // 徹底分析の「海外の反応 融合」: 各試合(ET日付)→ その試合のまとめ記事を索引化して島へ渡す。
  // 試合表の行から現地の反応へ送客＝このサイト固有の回遊（[[player-pages-seo-direction]]）。
  let gameArticles: Record<string, { id: string; sport: string; series: boolean }> | undefined;
  if (gamelog) {
    const byDate = new Map<string, typeof all>();
    for (const th of all.filter((t) => t.sport === 'mlb')) {
      const date = th.series?.date ?? th.id.slice(0, 10);
      const arr = byDate.get(date) ?? [];
      arr.push(th);
      byDate.set(date, arr);
    }
    const idx: Record<string, { id: string; sport: string; series: boolean }> = {};
    for (const g of [...gamelog.hitting, ...gamelog.pitching]) {
      if (idx[g.d]) continue; // 同日（打＋投）は1記事に集約
      const cands = byDate.get(etToJst(g.d)) ?? [];
      // 試合記事を優先で同定：watch-along シリーズ → 自軍＋相手タグ → 相手タグのみ。
      const m =
        cands.find((th) => th.series?.opponent?.ja === g.oppJa) ??
        cands.find((th) => (th.tags ?? []).includes(g.oppJa) && (th.tags ?? []).includes(gamelog.team)) ??
        cands.find((th) => (th.tags ?? []).includes(g.oppJa));
      if (m) idx[g.d] = { id: m.id, sport: 'mlb', series: Boolean(m.series) };
    }
    gameArticles = idx;
  }
  const threads = threadsOf(player, all);
  // 記事も成績も無ければハブを作らない（dynamicParams=false なので通常ここには来ないが保険）
  if (!hubEligible(player, all, season)) notFound();
  // タグLP（/tag/{正式名}）への導線。選手名タグの記事リンクはハブに向く設計（TagList）なので、
  // 「海外の反応 {選手名}」系KWの受け皿であるタグLPへは、ここからの内部リンクが実質唯一の入口。
  const hasTagPage = all.some((th) => (th.tags ?? []).includes(player.nameJa));
  const feed = buildFeed(threads, []);

  const rankLabels: RankLabels = {
    mlb: t('player.rankMlb'),
    al: t('player.lgAL'),
    nl: t('player.lgNL'),
    unit: t('player.rankUnit'),
  };
  // MLBロースター級の今季成績がある時だけ成績UIを出す（league=null=AAA等は除外＝hubEligible と整合）。
  const hasStats = hasMlbStats(season);
  const year = seasonYear(snap);
  // H1 直下の「今季の地の文」（成績がある選手のみ・実在値だけで生成＝薄ページ回避）。
  const lede = hasStats && season ? playerLede(player, season, year, locale) : undefined;

  const hubUrl = absoluteUrl(locale, `/player/${slug}`);
  const dateModified = asOfIso(snap.asOf);
  // Person を Athlete に格上げ（sport/所属/自URL/画像）。数値・所属は snapshot の実在値のみ（捏造しない）。
  const person = {
    '@type': ['Person', 'Athlete'],
    '@id': `${hubUrl}#person`,
    name: player.nameJa,
    // 別名は英語表記＋通称（PCA 等）。エンティティ照合で「本名でない呼ばれ方」を取りこぼさない。
    alternateName: player.nicknames?.length ? [player.nameEn, ...player.nicknames] : player.nameEn,
    jobTitle: '野球選手',
    sport: 'Baseball',
    url: hubUrl,
    image: absoluteUrl(locale, `/player/${slug}/opengraph-image`),
    ...(player.bio ? { description: player.bio } : {}),
    ...(hasStats && season?.team ? { memberOf: { '@type': 'SportsTeam', name: season.team } } : {}),
    ...(player.sameAs.length ? { sameAs: player.sameAs } : {}),
  };
  // オフの「よくある質問」＝去就ブロックと同じ事実の問い答え（画面と FAQPage を同じ配列から組む）。
  const stoveOn = Boolean(stove && stoveCat && stoveActive(stoveCat));
  const stoveFaq =
    stove && stoveOn
      ? buildPlayerStoveFaq(
          stove,
          { ja: player.nameJa, en: player.nameEn },
          stoveStats.players[String(player.mlbId)],
          stoveStats.season,
          stoveCat?.checkedAt,
        )
      : [];
  // オフは去就の更新日も中身の更新＝成績スナップショット（冬は止まる）より新しければそちらを出す。
  const pageModified =
    stove && stoveOn && (!dateModified || stove.asOf > dateModified.slice(0, 10)) ? stove.asOf : dateModified;
  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'ProfilePage',
        // 成績スナップショットの更新時刻＝毎時CI更新の鮮度シグナル（記事側 about:Person と双方向化）。
        // オフの間は去就の更新日のほうが新しければそれを使う（上の pageModified）。
        ...(pageModified ? { dateModified: pageModified } : {}),
        mainEntity: person,
        ...(threads.length
          ? { relatedLink: threads.slice(0, 25).map((th) => absoluteUrl(locale, `/${th.sport}/${th.id}`)) }
          : {}),
      },
      ...(stoveFaq.length
        ? [
            {
              '@type': 'FAQPage',
              mainEntity: stoveFaq.map((item) => ({
                '@type': 'Question',
                name: locale === 'en' ? item.q.en : item.q.ja,
                acceptedAnswer: { '@type': 'Answer', text: locale === 'en' ? item.a.en : item.a.ja },
              })),
            },
          ]
        : []),
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: t('nav.home'), item: absoluteUrl(locale, '') },
          { '@type': 'ListItem', position: 2, name: t('player.indexTitle'), item: absoluteUrl(locale, '/player') },
          { '@type': 'ListItem', position: 3, name: player.nameJa, item: hubUrl },
        ],
      },
    ],
  };

  const hero = hasStats && season ? pickHero(season) : null;
  // 直近の「試合」まとめ＝動画つき or シリーズ(watch-along)記事の最新（id 先頭の日付で新しい順）。
  // 試合性のある記事だけを対象にする（ただの議論スレを「試合」と誤ラベルしない＝誠実）。
  const latestGame = [...threads]
    .filter((th) => th.media?.kind === 'video' || th.series)
    .sort((a, b) => b.id.localeCompare(a.id))[0];
  // スティッキー・ミニヘッダ用の短いラベル（クライアント島には解決済み文字列を渡す）。
  const stickyLabel = hero
    ? hero.kind === 'warTotal'
      ? 'WAR'
      : hero.kind === 'wrc'
        ? t('player.heroTotalHitting')
        : hero.statLabel ?? ''
    : '';

  // 関連選手（同チーム優先 → ライバル/サイヤング文脈 → その他）。他ハブへ横リンクし回遊とトピッククラスタを強める。
  const myTeam = hasStats ? season?.team : undefined;
  const related = PLAYERS.filter((p) => p.slug !== slug && hubEligible(p, all, snap.players[String(p.mlbId)]))
    .map((p) => {
      const ps = snap.players[String(p.mlbId)];
      const sameTeam = myTeam && ps?.team === myTeam;
      const rivalLink = Boolean(p.rival || player.rival); // サイヤング/ライバル文脈の数珠つなぎ
      return { p, score: sameTeam ? 0 : rivalLink ? 1 : 2 };
    })
    .sort((a, b) => a.score - b.score)
    .slice(0, 6)
    .map((x) => x.p);

  // ヒーローの唯一の赤「MLB 1位」エンブレム＆シェア文フックの発火源＝WARレース由来の全体順位。
  // hero.caption(別指標の最良順位・lg<=5でscope化け)では誤発火/不発火の二重事故になるためここで固定。
  const warRankInfo = warRace ? warRank(warRace, player.mlbId) : null;

  // 今オフの去就。オフの検索（「{選手} FA」「{選手} 移籍先」）に成績より先に答える＝ヒーロー直下に置く。
  // 表示は NEXT MLB のポスティング最新情報と同じ部品（現在地→日程→相場→報道の時系列）。
  // ワールドシリーズが決着するまでは「FA予定」（まだFAではないものをFAと書かない＝ハブと同じ判定）。
  const stoveWsEnd = stove && stoveCat ? await worldSeriesEnd(stoveCat.season) : null;
  const stoveStatus = stove
    ? rowStatus(stove.route, stove.outcome, stoveStats.players[String(player.mlbId)], Boolean(stoveWsEnd))
    : null;
  const stoveRank = stove && stoveCat?.board.find((b) => b.jpSlug === slug || b.mlbId === player.mlbId)?.rank;
  // ヒーローに出す去就の1行（オフの間だけ）。順位があれば順位、無ければ道筋の一言。
  const stoveHero =
    stove && stoveStatus && stoveCat && stoveActive(stoveCat)
      ? {
          label:
            locale === 'en'
              ? `${stoveStatus.label.en}${stoveStatus.team ? `: ${stoveStatus.team.en}` : ''}`
              : `今オフ${stoveStatus.label.ja}${stoveStatus.team ? `：${stoveStatus.team.ja}` : ''}`,
          done: stoveStatus.done,
          text: stoveRank
            ? locale === 'en'
              ? `No. ${stoveRank} in MLB.com's free-agent rankings`
              : `MLB公式のFAランキング${stoveRank}位`
            : stove.route === 'opt-out'
              ? locale === 'en'
                ? 'Holds an opt-out this winter'
                : '契約を途中で破棄できるオプトアウト権を持つ'
              : locale === 'en'
                ? 'Contract is up this winter'
                : '契約が満了してFAに',
          linkLabel: locale === 'en' ? 'Latest on his future ↓' : '去就の最新情報 ↓',
        }
      : null;
  const stoveBlock =
    stove && stoveStatus && stoveCat && stoveActive(stoveCat) ? (
      <div id="stove" className="space-y-2">
        <PostingWatch
          watch={stove}
          en={locale === 'en'}
          heading={locale === 'en' ? 'Offseason tracker' : '今オフの去就（ストーブリーグ）'}
          levelLabel={
            locale === 'en'
              ? `${stoveStatus.label.en}${stoveStatus.team ? `: ${stoveStatus.team.en}` : ''}`
              : `${stoveStatus.label.ja}${stoveStatus.team ? `：${stoveStatus.team.ja}` : ''}`
          }
          routeLabel={
            stoveRank
              ? locale === 'en'
                ? `MLB.com FA ranking No. ${stoveRank}`
                : `MLB公式FAランキング${stoveRank}位`
              : locale === 'en'
                ? ROUTE_LABEL[stove.route].en
                : ROUTE_LABEL[stove.route].ja
          }
          windowLabel={locale === 'en' ? 'What happens next' : 'これからの日程'}
          // 去就が決まった（契約・再契約・残留・引退）後は、関心球団と相場を「決まる前」の記録として出す。
          suitorsLabel={t(stove.outcome ? 'prospects.watchSuitorsBefore' : 'prospects.watchSuitors')}
          marketLabel={t(stove.outcome ? 'prospects.watchMarketBefore' : 'prospects.watchMarket')}
          settled={Boolean(stove.outcome)}
          timelineLabel={t('prospects.watchTimeline')}
          asOfLabel={locale === 'en' ? `As of ${fmtDate(stove.asOf, true)}` : `${fmtDate(stove.asOf, false)}時点`}
          timelineLimit={2}
        />
        <Link href="/stove-league" className="inline-flex min-h-[44px] items-center text-sm text-ink-soft hover:text-ink hover:underline">
          {locale === 'en' ? 'All free agents and the offseason calendar' : 'FA注目選手と日程をストーブリーグのまとめで見る'} <span aria-hidden className="ml-1">→</span>
        </Link>
      </div>
    ) : null;

  return (
    <div className="space-y-8">
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }} />

      <Breadcrumbs
        items={[
          { name: t('nav.home'), href: '/' },
          { name: t('player.indexTitle'), href: '/player' },
          { name: player.nameJa },
        ]}
      />

      {hasStats && season && hero ? (
        <>
          <PlayerHero
            player={player}
            season={season}
            hero={hero}
            labels={rankLabels}
            asOf={snap.asOf}
            year={year}
            lede={
              // オフの間は地の文の最後に去就の一言を足す＝「成績のページ」に見えて離脱されないように。
              lede && stoveHero
                ? `${lede}${locale === 'en' ? ' This winter, the page also tracks where he goes next.' : '今オフの去就の最新情報も、このページで追っている。'}`
                : lede
            }
            warRank={warRankInfo}
            stove={stoveHero ?? undefined}
          />
          {stoveBlock}
          <PlayerStickyBar
            name={player.nameJa}
            heroLabel={stickyLabel}
            heroValue={hero.value}
            dotAccent={hero.role === 'two-way'}
          />
          <PlayerMarquee season={season} hero={hero} labels={rankLabels} name={locale === 'en' ? player.nameEn : player.nameJa} />

          {/* 成績の二次拡散導線。WAR全体1位の時はシェア文の先頭を「MLB WAR全体1位」に（rank連動・1位を外れたら自動で消える）。 */}
          <ShareButtons
            url={hubUrl}
            title={
              warRankInfo?.rank === 1
                ? playerShareText(player.nameJa, season, hero).replace('今季成績', `${year}年 MLB WAR全体1位`)
                : playerShareText(player.nameJa, season, hero)
            }
          />

          {/* 発見導線: カードメーカーはページ中段にあり埋もれるので、ファーストビュー近くから 1 タップで
              同じモーダルを開く入口を置く（gamelog がある選手＝メーカーが出る選手のみ）。 */}
          {gamelog && <MakeCardButton label={t('player.makeCard')} />}

          <PlayerDetail season={season} hero={hero} labels={rankLabels} />

          {/* 試合別の徹底分析（日付別の全成績・直近N/月フィルタ・162換算・WAR推移・画像出力）。
              gamelog ファイルがある選手だけ（今は大谷）。サイト本体は静的JSONを読むだけ＝API は叩かない。 */}
          {gamelog && (
            <div className="pt-4">
              <GamelogAnalysis log={gamelog} locale={locale} articles={gameArticles} shareUrl={hubUrl} />
            </div>
          )}

          {/* 球種別 徹底分析（投球割合/空振り/被wOBA/被弾の球種内訳＋ERA vs xERA）。
              球種データがある投手だけ（純投手/二刀流）。サイヤング予測の“中身の支配力”を語る素データ。 */}
          {arsenal && arsenal.pitches.length > 0 && (
            <div className="pt-4">
              <PitchArsenal arsenal={arsenal} season={seasonYear(snap)} locale={locale} />
            </div>
          )}

          {/* ④ WARレース（MVP/サイヤング争いを日次で）。focus がレースに居る時だけ（今は大谷）。 */}
          {gamelog && warRace?.players[String(player.mlbId)] && (
            <div className="pt-4">
              <WarRace race={warRace} focusId={player.mlbId} locale={locale} />
            </div>
          )}

          {/* 成績詳細 → 直近の試合まとめへの導線（相互リンク／回遊）。 */}
          {latestGame && (
            <Link
              href={`/${latestGame.sport}/${latestGame.id}`}
              className="group flex items-center justify-between border-y border-line py-3.5 text-sm font-semibold text-ink transition-colors hover:text-ink-soft"
            >
              <span className="inline-flex items-center gap-1.5">
                <svg viewBox="0 0 24 24" className="h-3 w-3 fill-current text-ink-mute" aria-hidden>
                  <path d="M8 5v14l11-7z" />
                </svg>
                {t('player.latestGame')}
              </span>
              <span aria-hidden="true" className="transition-transform duration-300 group-hover:translate-x-1">
                →
              </span>
            </Link>
          )}

          {/* 経歴・外部権威URL（E-E-A-T テキストは DOM に残しつつ低優先で畳む）。 */}
          <details className="group border-t border-line pt-2">
            <summary className="flex min-h-[44px] cursor-pointer list-none items-center justify-between text-sm font-semibold text-ink [&::-webkit-details-marker]:hidden">
              {t('player.about')}
              <span aria-hidden="true" className="text-ink-soft transition-transform group-open:rotate-180"><Chevron /></span>
            </summary>
            <p className="mt-1 max-w-prose text-sm leading-relaxed text-ink-soft">{player.bio}</p>
            {player.sameAs.length > 0 && (
              <p className="mt-2 flex flex-wrap gap-x-4 text-xs text-ink-soft">
                {player.sameAs.map((url) => (
                  <a key={url} href={url} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex min-h-[44px] items-center underline hover:text-ink">
                    {url.includes('wikipedia') ? 'Wikipedia' : url.includes('mlb.com') ? 'MLB.com' : '公式'}
                  </a>
                ))}
              </p>
            )}
          </details>
        </>
      ) : hasMinorStats(season) && season ? (
        // マイナー（AAA）でプレー中の選手（村上ら）。MLB 昇格前の「現在地」を専用の軽量詳細で誠実に。
        <MinorSeason player={player} season={season} year={year} asOf={snap.asOf} locale={locale} />
      ) : (
        // 成績がまだ無い選手（記事だけ）。名前＋経歴の最小ヘッダ。
        <section className="border-b border-line pb-6">
          <span className="text-xs font-medium uppercase tracking-[0.2em] text-ink-mute">{t('player.eyebrow')}</span>
          <h1 className="mt-2 text-3xl font-bold text-ink sm:text-4xl">
            {player.nameJa}
            <span className="ml-2 text-base font-normal text-ink-soft">{player.nameEn}</span>
          </h1>
          <p className="mt-3 max-w-prose text-sm leading-relaxed text-ink-soft">{player.bio}</p>
          {player.sameAs.length > 0 && (
            <p className="mt-2 flex flex-wrap gap-x-4 text-xs text-ink-soft">
              {player.sameAs.map((url) => (
                <a key={url} href={url} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex min-h-[44px] items-center underline hover:text-ink">
                  {url.includes('wikipedia') ? 'Wikipedia' : url.includes('mlb.com') ? 'MLB.com' : '公式'}
                </a>
              ))}
            </p>
          )}
        </section>
      )}

      {threads.length > 0 && (
        <section>
          <div className="mb-5">
            <SectionHeading label={t('player.articles', { name: player.nameJa, count: threads.length })} lead />
          </div>
          <ul className="grid gap-x-8 gap-y-10 sm:grid-cols-2 lg:grid-cols-3">
            {feed.map((item, i) => (
              <li key={feedKey(item)}>
                <FeedCard item={item} locale={locale} priority={i === 0} />
              </li>
            ))}
          </ul>
          {hasTagPage && (
            <Link
              href={`/tag/${encodeURIComponent(player.nameJa)}`}
              className="group mt-8 flex items-center justify-between border-y border-line py-3.5 text-sm font-semibold text-ink transition-colors hover:text-ink-soft"
            >
              <span>{t('player.tagHub', { name: player.nameJa })}</span>
              <span aria-hidden="true" className="transition-transform duration-300 group-hover:translate-x-1">
                →
              </span>
            </Link>
          )}
        </section>
      )}

      <FaqList
        faq={stoveFaq}
        en={locale === 'en'}
        heading={locale === 'en' ? `${player.nameEn}: offseason FAQ` : `${player.nameJa}の去就についてよくある質問`}
      />

      {related.length > 0 && (
        <section className="pt-2">
          <div className="mb-3">
            <SectionHeading label={t('player.relatedTitle')} level="h3" />
          </div>
          <div className="flex flex-wrap gap-2">
            {related.map((rp) => (
              <Link
                key={rp.slug}
                href={`/player/${rp.slug}`}
                className="inline-flex min-h-[40px] items-center rounded-[2px] border border-line px-3.5 text-sm text-ink-soft transition-colors hover:border-ink hover:text-ink"
              >
                {locale === 'en' ? rp.nameEn : rp.nameJa}
              </Link>
            ))}
          </div>
        </section>
      )}

      <p className="text-sm">
        <Link href="/player" className="text-ink-soft hover:text-ink hover:underline">
          ← {t('player.indexTitle')}
        </Link>
      </p>
    </div>
  );
}
