# Provenance

Append-only. One row per change to a deliverable.

|Date|Change|Why|Evidence|Who|Verified|
|---|---|---|---|---|---|
|—|empty HISTORY_WATCH fail-fast;refuse numeric wraps|cfg/harness audit|src/{config,history}.ts,scripts/demo-sortie,tests/browser/run.py|config-rev|check/validate|
|2026-12-13|StreamKind;LOG_LEVELS/isLogLevel;own-key parseHistoryQuery|term split;dup;proto|src/{registry,collector,logtypes,log-search,history}.ts|design-rev|tc;check/validate|
|2026-12-13|Metrics Pick<Sample>;LOG_LEVELS/ToastTimers private|10 dup;dead exports|src/{stats,logtypes}.ts,web/alerts.ts|minimalism-rev|tc;check/validate|
|2026-12-13|Connecting copy names target(term/desktop/wall)|bare Connecting…|web/{term,desktop,wall}.ts|ui-rev|viz;check/validate|
|2026-12-13|web/timers.ts closes browser timers/AbortSignal|unreplayable clock|web/{timers,app,resources,nomad,desktop}.ts|determinism-rev|repro;check/validate|
|2026-12-13|Time tc/test;CI cache+Makefile;log skip;no-sh fail|untimed;stale cache|package.json,Makefile,.github/workflows/ci.yml|gate-rev|82;check/validate|
|2026-12-13|Profiles mode;O_NOFOLLOW Nomad;fsync SBOM;keys doc|0755;TOCTOU;torn|src/{config,nomad}.ts,scripts/sbom.ts,docs/recovery.md|recovery-rev|repro;check/validate|
|2026-12-13|Login --hair(#62766a->#7d9084,5.1:1);COLORS.raised/hair|unowned hex 3.55:1|src/loginpage.ts,web/viz/model.ts|ui-rev|5.1:1;check/validate|
|2026-12-13|Sync threat/sec->bf3b4ad(Sec-Fetch,enum,preload,rid)|stale 90fa6cc|docs/THREAT_MODEL.md,SECURITY.md,b0b21c0,277892d,b8d55ca|threat-model|rel;check/validate|
|2026-12-13|Sync threat/sec->90fa6cc(idemp,childEnv,Biome,git)|stale 8972e1b|docs/THREAT_MODEL.md,SECURITY.md,6d5c14f|threat-model|rel;check/validate|
|2026-12-13|Bare-clone SBOM licenseFor exits 1(make install)|50/54 NOASSERTION|scripts/sbom.ts,tests/release.test.ts|repro-rev|repro;check/validate|
|2026-12-13|GPU factories->makeGpuView;drop stale comments|dup wrappers;old notes|web/viz/{gpu,model}.ts,web/app.ts,src/history.ts|slop|check/validate(1036)|
|2026-12-13|Drop rejected. ignore;make help full;kill pgrp|stray;leaked kids|.gitignore,Makefile,tests/browser/run.py,caa715d|ci|v;rel;ast|
|2026-12-13|lstatSync symlink HISTORY refuse;EADDRINUSE->bind|statSync;wrong err|src/{history,server}.ts|config-rev|repro;check/validate|
|2026-12-13|Pin LC_ALL=C on profile-probe PSLIST awk|UTF-8 collation/substr|src/probes.ts|portability-rev|32;check/validate|
|2026-12-13|Seeded fuzz:desktopws & promlabel/dashboard(0)|VNC/label unfuzzed|tests/fuzz-{desktopws,promlabel-dashboard}.test.ts|fuzz|2k;check/validate|
|2026-12-13|Extract src/timers.ts & web/mean.ts leaves|spawn coupling;bytes|src/{timers,spawn}.ts,web/{mean,bytes}.ts|arch|tc;check/validate|
|2026-12-13|foreign_key_check open/backup;--verify-history|orphan broke restore|src/{history,cli,server}.ts,docs/recovery.md|recovery-rev|repro;check/validate|
|2026-12-13|Dedupe fake-timers;drop DATE_MAX_MS;fix docs|7 dup queues;dead|tests/fixtures/fake-timers.ts,web/time.ts,src/spawn.ts|slop|tc;check/validate|
|2026-12-13|Time local validate/sbom;pin empty-inputs SKIP|hid timing;SKIP|package.json,tests/release.test.ts|gate|repro;check/validate|
|2026-12-13|Perf:metrics name-set,1 LogSearch,demote br|O(n^2);array;slow br|src/{metrics,log-search,assets,server}.ts|perf|bench;check/validate|
|2026-12-13|CI matrix.os=runner;Dependabot .tool-versions|include drift;pins|.github/{workflows/ci.yml,dependabot.yml}|infra|YAML;check/validate|
|2026-12-13|Dialog --hair+route left rail;drop glass note|orange semantics|web/style.css,src/loginpage.ts|identity-rev|grep;v|
|2026-12-13|Accept-Encoding:* compresses via wildcard q|bare * identity|src/assets.ts,tests/assets.test.ts|webperf-rev|repro;check/validate|
|2026-12-13|Extract src/{error,requestid,cli}.ts leaves|decouple log/server|src/{error,requestid,cli,log,server}.ts|arch|same|
|2026-12-13|Tailscale daemon pick POSIX awk vs grep -o|BusyBox no grep -o|src/probes.ts|portability-rev|dash|
|2026-12-13|Pin LC_ALL=C on k0s TAILSCALE_STATUS grep|UTF-8 [A-Za-z]|src/probes.ts|portability-rev|repro;check/validate|
|2026-12-13|Pin 27 Biome rules blocking;annotate run.py|unguarded;untyped|biome.json,tests/browser/run.py|lint|repro;check/validate|
|2026-12-12|Guard non-finite mem/VRAM;div-first hist mean|Inf/NaN;overflow|src/history.ts,web/{telemetry,history}.ts|num|repro;check/validate|
|2026-12-13|check-tools git;start guard;test-one/shellcheck|git SKIP;503;missing|Makefile,package.json,README.md,AGENTS.md|dx(a)|repro;check/validate|
|2026-12-12|Fuzz history & bounded();non-finite->null;cap|NaN/Inf|src/history.ts,tests/fuzz-{history-store,concurrency}.test.ts|fuzz|400;check/validate|
|2026-12-12|Re-judge collectOutput cap on prefix;fuzz spawn|UTF-8 U+FFFD|src/spawn.ts,tests/fuzz-{spawn,log-registry}.test.ts|fuzz|repro;check/validate|
|2026-12-12|check-tools openssl;named prereq errs Nomad/CLI|unnamed tool errs|Makefile,tests/{nomad,cli,release}.test.ts|gate|repro;check/validate|
|2026-12-13|Browser sortie self-resolve;POSIX-sh pins|${0%/*} PATH/symlink|tests/browser/sortie,tests/{probes,stats}.test.ts|portability-rev|check/validate|
|2026-12-12|Refuse profile delete on trash fail;preset exp|rm lost script|src/profiles.ts,web/{presets,app}.ts,docs/recovery.md|rec|repro;check/validate|
|2026-12-12|Sync threat/sec->8b914bd(childEnv,caps,PID_MAX)|stale 445f7b2|docs/THREAT_MODEL.md,SECURITY.md|threat-model|t;check/validate|
|2026-12-12|Nomad strict keys & 0644 token;ready TLS;DB!=bind|typos->HTTP;0644|src/{nomad,server}.ts,docs/nomad.md|config-rev|repro;check/validate|
|2026-12-12|Cancel pipe-term readers;stopAll clears idle|held pipes;timers|src/server.ts|life|702;v|
|2026-12-12|Named CLI exit 2;sbom exit 1;stand-in exit 2|wrong usage;trace|src/server.ts,scripts/{sbom.ts,demo-sortie}|CLI|repro;check/validate|
|2026-12-12|Move clocks->src/clock.ts;drop errnoCode dup|sqlite pull;dup|src/{clock,config,sortie,collector,profiles}.ts|arch|tc;81;check/validate|
|2026-12-12|Name untagged-HEAD SKIP;version expect out try|silent skip;catch|tests/release.test.ts|gate|repro;v|
|2026-12-12|Unify trashDest suffix->next-after-max _000001|-2 evicted newest|src/profiles.ts|perf|repro;check/validate|
|2026-12-12|Demo handles history,sshProbe --,@@moved,artif|demo panels broke|scripts/demo-sortie,src/{server,artifacts}.ts|func|repro;chk|
|2026-12-12|Dialog scrim --night;placard head;plain Launch|navy scrim;+ icon|web/{style.css,index.html}|ui|viz;check/validate|
|2026-12-12|Pin dialog::backdrop --night;viz pins palette|off-palette navy|web/style.css,tests/viz.test.ts|ui|grep;check/validate|
|2026-12-12|Sync threat/sec->5c61e13(childEnv,OTLP,df,uv)|stale 445f7b2|docs/THREAT_MODEL.md,SECURITY.md|threat-model|rel;check/validate|
|2026-12-12|Sync threat/sec->445f7b2(OTLP log,/healthz,slot)|wrong OTLP log|docs/THREAT_MODEL.md,SECURITY.md,2a2278b,42ddd4b|threat-model|t;check/validate|
|2026-12-12|test-one bare basename;bun guards;make clean|text.test.ts fail|Makefile,package.json,README.md|dx|repro;v|
|2026-12-12|History quick_check+fsync+unlink;log bad trash|corrupt;silent fail|src/{history,profiles}.ts,docs/recovery.md|rec|repro;check/validate|
|2026-12-12|A11y r6:live hint,kbd scroll,aria-disabled,h3|scroll/tab/heading|web/{index.html,app.ts,lanes.ts,resources.ts}|a11y|28;check/validate|
|2026-12-12|Sync THREAT_MODEL->42ddd4b(CLI,Dependabot,RFB)|stale b641837|docs/THREAT_MODEL.md|threat-model|rel;check/validate|
|2026-12-12|Bare logLine bound clock;trash now;sort labels|Date.now()/order|src/{log,requestctx,server,profiles,metrics}.ts|DST|repro;check/validate|
|2026-12-12|Pin 71 clean non-recommended Biome rules|preset left holes|biome.json,tests/release.test.ts|lint|v;rel 28|
|2026-12-12|Dedupe parseInstantMs->root instant.ts|55-line dup drift|instant.ts,src/time.ts,web/time.ts|min|21;check/validate|
|2026-12-12|LocalLaunchBudget.reserve fails closed non-count|neg/NaN bypassed|src/launch-budget.ts,docs/THREAT_MODEL.md|DDD|repro;check/validate|
|2026-12-12|mountOperations & resourceOverview mount once|re-call dupes|web/{operations,resources}.ts|life|tcheck/validate|
|2026-12-12|Hoist segmenter,1-pass summary,RegExp,SQL prep|allocs/SQL|web/{viz/model,telemetry}.ts,src/{profiles,history}.ts|perf|bench;check/validate|
|2026-12-12|paseo SSH & port sortie kinds;skip flags|folded to other|src/{registry,server,sortie}.ts|des|45;check/validate|
|2026-12-12|Sync THREAT_MODEL->86f0de5(scrub,rid,MAX_FLEET)|stale fb8f180|docs/THREAT_MODEL.md|threat-model|rel;check/validate|
|2026-12-12|Share formatBytes;replace same-at;NaN;PS_ARGS|drifted bytes;NaN|web/{bytes,app,resources,telemetry}.ts,src/metrics.ts|qual|repro;check/validate|
|2026-12-12|Provisioning.submit joins keyed/unkeyed dupes|mixed retries duped|src/provisioning.ts|idemp|repro;24|
|2026-12-12|Name SKIP missing shells & TEST_FULL_GRAPHICS|silent skips|tests/{stats,metrics}.test.ts,tests/browser/run.py|CI|repro;v; not run|
|2026-12-12|Dependabot npm->bun;CI push scoped main & v*|no bun.lock;dup CI|.github/{dependabot.yml,workflows/ci.yml}|infra|YAML;check/validate|
|2026-12-12|reserve refuses bad count/cap;workloadTTL<=30d|neg cap;ttl>30d|src/{launch-budget,launch}.ts|DDD|repro;38|
|2026-12-12|Obs:rid artifact/budget/Nomad,kind,no "",resume|blind spots|src/{artifacts,server,sortie,registry,collector}.ts|obs|137;tcheck/validate|
|2026-12-12|cleanLaunchResult collapses spawn->cannot run|leaked binary path|src/sortie.ts|perf|repro;check/validate|
|2026-12-12|Shared trashDest;schema-only TTL;check perl|clobber;OS TTL|src/{profiles,sortie,launch}.ts,scripts/demo-sortie|portability-rev|20;dash|
|2026-12-12|Extract src/errno.ts leaf;doc insights facade|wrong owner;budget|src/{errno,profiles,config,launch,server}.ts|arch|637;v|
|2026-12-12|Paseo start idemp:same port joins;diff refused|retry gave 502|src/{paseo,server}.ts,docs/THREAT_MODEL.md|idemp|repro;check/validate|
|2026-12-12|Log error causes vs silent 502/null(Nomad/GPU)|swallowed causes|src/{server,history}.ts,web/{profile-views,app}.ts|resil|t;tcheck/validate|
|2026-12-12|Biome via bun;CI fail time;EPOCH->0;py>=3.10|node shim;bash -e|package.json,.github/workflows/ci.yml,Makefile|build|626;check/validate|
|2026-12-12|B612 OFL texts;make sbom;Dependabot;Playwright|missing OFL/SBOM|web/fonts/OFL-B612{,-Mono}.txt,scripts/sbom.ts,Makefile|dep|rel 26;check/validate|
|2026-12-12|routeCaption displayColumns;stderr UTF-8 flush|CJK width;tail drop|web/viz/model.ts,src/{collector,server}.ts|enc|626;check/validate|
|2026-12-12|Log profile durability fails;Nomad cancel body|silent;leaked sock|src/{profiles,nomad}.ts|err|t;tc;check/validate|
|2026-12-12|Sync AGENTS.md(script,Biome,Layout,OTLP);dups|stale;broken tsc|AGENTS.md,tests/{server,idempotency}.test.ts|rules|check/validate|
|2026-12-12|Modulepreload lanes(#map-view) low;meta low|lanes waterfall|src/server.ts,web/index.html|webperf-rev|94;check/validate|
|2026-12-12|check-tools python3/curl;desktop;RUNNER_TEMP|cryptic;$HOME|Makefile,tests/desktop.test.ts,.github/workflows/ci.yml|build|verify|
|2026-12-12|CLI:--help/-V->0,bad->2;export parseCliArgs|--help booted srv|src/server.ts,scripts/demo-sortie|CLI|cli;check/validate|
|2026-12-12|Nomad idemp:10m DedupLedger(409),coalesce,key|retry re-submitted|src/server.ts,web/nomad.ts,docs/nomad.md|idemp|repro;tc|
|2026-12-12|UX:named dialog err recovery;Profiles discard|busy/stale|web/{nomad,history,artifacts,doctor,resources}.ts|ux|611;v|
|2026-12-12|Compress polled GET /api/* JSON>=1KiB(zstd/br)|raw JSON 7.3->0.37K|src/{assets,server}.ts,docs/THREAT_MODEL.md|webperf-rev|repro;check/validate|
|2026-12-12|Inject clock & jobId into Provisioning|UUID broke replay|src/{provisioning,config,server}.ts|DST|repro;t|
|2026-12-12|Break 2 cycles via src/logtypes.ts & web/types|log & chunk cycles|src/{logtypes,log,requestctx}.ts,web/{types,app}.ts|arch|0 SCC;tc|
|2026-12-12|Nomad dedup:coalesce,10m replay(409),page key|dup cluster writes|src/server.ts,web/{nomad,app}.ts|idemp|repro;t|
|2026-12-12|Gate make test on check-deps;budgets;prereqs|19 fails;10B over|Makefile,tests/{assets,release}.test.ts,README.md|dx|verify 603|
|2026-12-12|lampOf defaults unknown->caution(stopped=idle)|hid in stopped|web/viz/model.ts|des|4 suites|
|2026-12-12|2-round fold(ẞ->ss);lone-surrogate clean|ẞ/ß;NFC U+FFFD|src/{log-search,metrics,history}.ts,web/app.ts|enc|t(rev)|
|2026-12-12|Pipe fallback no PTY;timeout 1;PATH bash|PTY CI;-s KILL|src/{server,stats}.ts,scripts/demo-sortie|portability-rev|PTY;bash|
|2026-12-12|Cockpit identity(B612,night-green,radii)+a11y|SaaS look;a11y|web/{style.css,index.html,app.ts},src/loginpage.ts|ui|a11y;check/validate|
|2026-12-12|Single-pass logLine(LogEntry->src/log.ts)|3x alloc;__proto__|src/{log,log-search}.ts|perf|153->63ms|
|2026-12-12|Enforce id/cmd/count in builders(term/copies)|bypassed HTTP|src/{launch,copies}.ts|build|3 suites|
|2026-12-12|Type cleanup:no fake Promise,sortedByAgent|casts;dup drift|src/{idempotency,gauntlet,log-search,artifacts,sortie}.ts|qual|tc;tests|
|2026-12-12|Dedupe [Unreleased];Releasing steps;0.4.0 audit|dup;no release doc|CHANGELOG.md,CONTRIBUTING.md,docs/provenance.md,f7fd8ab,19332fb|rel|chk|
|2026-12-12|Sync SECURITY/THREAT_MODEL redaction;changelog|stale exceptions|SECURITY.md,docs/THREAT_MODEL.md,tests/release.test.ts,46d6476,e287e68|rel|rel;chk|
|2026-12-12|Comm-aware starttime;CRLF Prom;LCG;runner.arch|$22;CRLF;RANDOM|src/{server,metrics}.ts,scripts/demo-sortie|portability-rev|chk(522)|
|2026-12-12|Gate run/demo;check-vnu JRE 21;repro path|503;JVM;path leak|Makefile,tests/release.test.ts,README.md|build|repro;chk|
|2026-12-11|Share src/promlabel.ts;age() calls since() once|dup esc;2x clock|src/{promlabel,registry,metrics}.ts,web/app.ts|min|chk(516)|
|2026-12-11|Redact doctor/launch/desktop;COOP/Permissions|unredacted;headers|src/{sortie,server}.ts|sec|srv;tc|
|2026-12-12|useDefineForClassFields;pin tsconfig;null chk|unpinned;== null|tsconfig.json,tests/release.test.ts,web/app.ts|lint|chk|
|2026-12-12|Sync AGENTS.md(audit,CHANGELOG,POSIX,redaction)|missing gates|AGENTS.md,CHANGELOG.md|rules|chk|
|2026-12-11|diffFleet & Activity fold ids to NFC|NFD->NFC false dup|web/alerts.ts|des|chk(426)|
|2026-12-11|Latest journal by name(ls -r);ServerClock;NaN|mtime;epoch 0|src/gauntlet.ts,web/{alerts,app}.ts|time|t;chk|
|2026-12-11|Initial cockpit:fleet,topo,telem,terms,GPU/2D|browser cockpit|sortie schema;4.3s ssh->1 stream|user|20;tsc;VNU|
|2026-12-11|L->R topo(no radar);gauntlet totals/tok/s;45s|no radar;agg tok/s|gauntlet 1.59.0 journal(600s)|user|24;VNU;6VM|
|2026-12-11|Fleet /metrics Prom merge(9464,scrape_up);tok/s|Prom over tailcat|sortie ssh+gauntlet 9464|user|28;tsc|
|2026-12-11|Skip md arrays in disk throughput like dm-|md RAID 2x I/O|src/stats.ts VIRTUAL_DISK|telem|repro;chk|
|2026-12-11|Output-only tok/s;clear fail;pipefail;exported_*|2x think;curl\|head|src/{metrics,server}.ts;gauntlet a75d251|telem|repro;chk|
|2026-12-11|run_start+5000 events(truncated);GAUNTLET_HOME|cut start;moved|src/gauntlet.ts,web/app.ts,a75d251|telem|bash;chk|
|2026-12-11|Drop 0 outcomes;anonymized demo;retake pngs|0 wrap;leaked repo|web/app.ts,scripts/demo-sortie,docs/{full,potato}.png|user|34;VNU|
|2026-12-11|Gate launch env/image & message;label[hidden]|bad flags;grid|web/{app.ts,index.html,style.css}|user|34;VNU|
|2026-12-11|Fleet substring filter narrows list & topo|easy filter|web/{app.ts,index.html,style.css}|user|34;VNU|
|2026-12-11|Log-compressed tmog scope(warpX) both renderers|time compression|web/viz/{model,potato,gpu}.ts,tests/scope.test.ts|user|38;2D/GL|
|2026-12-11|Retake docs/{full,potato}.png w/ filter & scope|shots predated|docs/{full,potato}.png|docs|1600x1000|
|2026-12-11|Pin exact deps+bun@1.4.5;Bun.file().text()|pins & built-ins|package.json,src/profiles.ts|user|chk(38)|
|2026-12-11|Add Makefile shortcuts;update README Develop|common shortcuts|Makefile,README.md|user|make chk|
|2026-12-11|200-VM UI:compact/bulk,dot-grid,dock,512/16,30fps|200 VMs,lag,leak|web/{app.ts,index.html,style.css},src/server.ts,docs/fleet.png,0fa24e7|user|44;VNU|
|2026-12-12|k0s Tailscale paths card;profile first;demo|AWS relay;views|src/probes.ts,web/index.html,scripts/demo-sortie,0c746f1,e1f0597,b622656|user|46;VNU; Not run against a live worker: none of the ru|
|2026-12-12|Start page 7 summary cards;filter gauntlet_ver|fleet summary|web/{dashboard.ts,app.ts,index.html},docs/summary.png|user|48;VNU|
|2026-12-12|Launch uses sortie run when in schema else up|0.17.0 replaced up|sortie 0.17.0,src/{sortie,launch}.ts,README.md|user|43;schema|
|2026-12-12|Bulk Check/Update /api/sessions/:id/components|bulk update 200VM|src/server.ts,web/app.ts,scripts/demo-sortie|user|47;VNU; Not run: the page in a browser, a real machin|
|2026-12-12|Fleet Activity strip,toasts(3/6s),Notify,title|alert 200 rows|web/{alerts.ts,app.ts,index.html,style.css}|user|54;VNU|
|2026-12-12|Launch presets & 1-20 copies /api/launch|easy 200VM launch|web/{presets.ts,app.ts,index.html},src/{copies,server}.ts|user|chk;VNU; Not run: the dialog in a browser, copies agai|
|2026-12-12|1-awk /proc;df/ps 5th;disk busy%,err/drop,OOM|cheap telemetry|src/stats.ts,web/app.ts,scripts/demo-sortie|Marcel|74;bash; not run against a remote machine or mawk/busy|
|2026-12-12|1-line bulk bar(Pull/Check,All shown);.where|wrapped/clipped|web/{index.html,style.css,app.ts}|Marcel|20VM;VNU|
|2026-12-12|Condense docs & comments;doc rule AGENTS.md|fewer words|README.md,docs/features.md,AGENTS.md|user|74;check/validate|
|2026-12-12|Read /proc/<pid>/stat & /proc/sys/kernel/*|no tool shelling|src/{stats,server}.ts,web/app.ts,scripts/demo-sortie|Marcel|74;busybox; Not run on a remote machine, on mawk, or on a|
|2026-12-12|/ws/desktop RFB/ssh,tabs,wall,Clone,@novnc 1.7(TLA)|req:VNC wall/clone|src/desktop.ts,Xtigervnc|Marcel|chk(76),live 6/8|
|2026-12-12|VNC bar,/kill(2..4194304),retrans,90%/10%/OOM|200-host|web/{desktop,alerts,app}.ts,src/{server,stats}.ts|Marcel|chk78,VNU,live|
|2026-12-12|Term show(7-40hex),dmesg,idle,shift-tick,Reconn|bulk ops|src/server.ts(termArgv),web/{app,desktop}.ts,963513b|Marcel|chk78,VNU,live|
|2026-12-12|Flat UI:solid,no glow/wash/anim/halos,COLORS|glow|web/{style.css,term.ts},web/viz/{gpu,model,potato}.ts|identity-rev|chk77,>=5.6:1; Not run in a browser.|
|2026-12-12|Add THREAT_MODEL&SECURITY;fix README/AGENTS|missing doc|src/{server,config,launch,profiles,desktop,stats}.ts|threat|chk77,rg|
|2026-12-12|Repro buildPage(sha256);evict/502;bun 1.4.5|path chunks|src/server.ts,Makefile,.tool-versions|build|chk151,2-path|
|2026-12-11|Unknown SORTIE_MANAGER_* fails;XDG def;fuzz|typos;0-iter|src/config.ts,config.example,web/viz/model.ts|config-rev|chk,loud|
|2026-12-12|isolatedModules;retryMs;else;errnoCode;sc.10|drift;casts|tsconfig.json,web/app.ts,src/{idempotency,profiles,server}.ts|lint|chk285; not run locally (VNU_JAR unset, exits 2)|
|2026-12-11|Drop @types/three;@fontsource->dev;CI sha256 vnu|dup types;float|package.json,bun.lock,NOTICE,ci.yml|deps|chk(289),VNU|
|2026-12-11|Sync AGENTS.md:Registry,/login#<tok>,pid,schema|vague names|AGENTS.md|rules|chk(299); not run (VNU_JAR unset, exits 2)|
|2026-12-11|Split Registry->registry&bounded->spawn|mixed;conc|src/{registry,log,spawn,copies,server}.ts|arch|chk310; not run (VNU_JAR unset, exits 2)|
|2026-12-11|CI:ubuntu-24.04,no creds,15m,cancel,retry|drift;leak|ci.yml,.gitignore,tests/release.test.ts|infra|chk318,YAML; not run (VNU_JAR unset, exits 2)|
|2026-12-11|SHA-pin CI actions,1 vnu hash,UTC val;collector fld|float tags;locale|ci.yml,package.json,src/collector.ts|infra|chk; not run (VNU_JAR unset, exits 2)|
|2026-12-11|Move @fontsource/b612&-mono back to prod deps|503 on --prod|package.json,bun.lock,NOTICE|deps|503->200,chk368|
|2026-12-11|Sync THREAT_MODEL/SECURITY:T9 redact,T2->T1,0.4.0|stale redact doc|src/{probes,server,log,metrics}.ts|threat|chk,VNU|
|2026-12-11|CSP connect-src cfg.port;securityHeaders;rm dup|hardcoded :7777|src/{server,collector}.ts,THREAT_MODEL,SECURITY|threat|tsc,chk; not run (VNU_JAR unset, exits 2)|
|2026-12-12|Dedup fuzz->fuzz-harness.ts;rm fuzz-seed.ts|dup TS2300|tests/fixtures/fuzz-harness.ts,fuzz-*.test.ts|qual|chk(418)|
|2026-12-12|diffFleet deletes NFC-folded key,not raw id|NFC+NFD gone|web/alerts.ts(diffFleet)|qual|repro,alerts19|
|2026-12-12|Demo doctor emits ok not pass|pass->caution|scripts/demo-sortie(doctor)|perf|repro,chk|
|2026-12-12|Severity toasts;--selection;flat scope|amber;glow|web/{style.css,alerts,app}.ts,web/viz/{gpu,potato}.ts|identity-rev|chk451; not run (VNU_JAR unset, exits 2)|
|2026-12-12|Supply-chain:trustedDependencies:[],npmjs,audit|implicit trust|package.json,bun.lock,bunfig.toml,ci.yml|deps|frozen,audit|
|2026-12-11|CI shellcheck 0.10.0 sha256 tarball Linux&macOS|apt/brew drift|ci.yml,Makefile,package.json,AGENTS.md,6c881ab0,bbd2f148|infra|Linux sha256|
|2026-12-11|foldedKey padded/İ&sessionEnv;reject file/dot|key leak;EEXIST|src/config.ts,config.example|config-rev|repro,chk|
|2026-12-11|logUnhandled;debug perf rid;ssh kind;stream out|unstruct stacks|src/{log,server,profiles,collector}.ts|obs|chk|
|2026-12-12|isolatedDeclarations&noErrorTrunc;18 annots|impl exports|tsconfig.json,src/{session,profiles,desktop,collector}.ts|lint|chk467,tsc; not run locally (vnu.jar absent, exits 2)|
|2026-12-12|logUnhandled clock;sort byAgent;rm Math.random|Date.now&order|src/{log,server}.ts,web/app.ts|DST|repro,chk|
|2026-12-12|Rm attentionLines,_title(openTerm),1-item loop|dead code|web/{alerts,term}.ts,web/viz/potato.ts|min|t(41),chk|
|2026-12-11|Log non-/api refusals(rid/route/reason);font rid|silent 421/403|src/server.ts|obs|chk|
|2026-12-11|Share 1 layout&groups;backward GPU clear;1x x|2x layout/frame|web/viz/{model,potato,gpu}.ts,web/app.ts|perf|tsc,viz,chk|
|2026-12-12|redactDeep browser sortie JSON;CSP/Perm-Policy|creds leaked|src/{redact,server,copies}.ts|sec|repro,chk(502)|
|2026-12-12|Name-sort byAgent wire order in parseJournal/agg|replay order|src/gauntlet.ts|DST|repro,chk(518)|
|2026-12-11|WeakMap ETag&no Buffer copy;sshWaiting head idx|1.6ms hash;O(n)|src/{assets,server}.ts|perf|1.6->0.3ms|
|2026-12-12|api() body timeout;15s login;VNC err;EACCES;cause|hung;lost err|web/app.ts,src/{server,launch}.ts|err|repro,chk518+|
|2026-12-12|Preload /api/sessions;defer hidden-tab DOM draw|unseen redraw|web/{index.html,app.ts}|webperf-rev|gz 4.8/5.4/26k|
|2026-12-12|Tests termArgv/redactDeep/escLabel/surrog|untested|tests/{launch,probes,metrics,sortie,server}.test.ts|test|chk526|
|2026-12-11|Fractional counters->missing;fromEntries __proto__|frac;proto mut|src/{stats,sortie}.ts|TDD|red->grn,chk|
|2026-12-12|Sync AGENTS.md:promlabel,/login,/metrics,WS cap|omitted module|AGENTS.md|rules|chk(531),val 2|
|2026-12-12|Extract requestctx,concurrency,desktopws,login|upward dep|src/{requestctx,concurrency,desktopws,loginpage,server}.ts|arch|chk|
|2026-12-12|Doc audit:bash/py3 VNC;enterRequest;docstrings|stale|docs/features.md,src/{log,stats,redact,probes}.ts,AGENTS|docs|chk534|
|2026-12-12|Cap remote per-core index<=1024(MAX_CORE_INDEX)|cpu1e8 sparse[]|src/stats.ts|sec|2.8s->1ms,chk|
|2026-12-12|Clear keepOnClose timer;skip py test if host VNC|timer leak;5901|src/server.ts,tests/desktop.test.ts|life|chk,reap|
|2026-12-12|Prefilter /proc/*/cmdline grep -l -rfbport;PATH|tr >5s timeout|src/desktop.ts,tests/desktop.test.ts|rel|2s->0.03s,chk|
|2026-12-12|CI setup-java 21.0.5+11->21.0.5+11.0.LTS|Adoptium semver|ci.yml,tests/release.test.ts,db32c0c,6a0805f|rel|CI green|
|2026-12-12|desktop.test.ts py3-fallback skips w/o /proc|macOS no /proc|tests/desktop.test.ts,CI 48912321569|rel|desktop10,CI|
|2026-12-12|Launch NFC/NFD tests APFS vs Linux;existing() doc|APFS input first|tests/launch.test.ts,src/launch.ts|rel|launch15,CI|
|2026-12-12|Cached-ls replay uses false from PATH vs /bin|macOS /usr/bin|tests/server.test.ts|rel|server58,CI|
|2026-12-12|Release 0.6.0|desktop/mac|package.json,SECURITY.md,THREAT_MODEL.md,CHANGELOG.md,ffc9584,7724aa2,6ef333d|Marcel|CI 48912827438|
|2026-12-12|Session names&search labels;auth inventory metrics|no extra SSH|web/app.ts,src/server.ts|maint|server.test|
|2026-12-12|Opt-in Nomad catalog,job controls&alloc metrics|trusted jobs|src/{nomad,server}.ts,web/app.ts|maint|Nomad 2.1.1|
|2026-12-12|Wake managed Nomad server for catalog mutations|isolate;idle stop|src/{server,nomad}.ts|maint|cold-start/stop|
|2026-12-12|Nomad placement,alloc->session&task logs|diag alloc|src/{nomad,server}.ts,web/nomad.ts,docs/nomad.md|maint|nomad/srv|
|2026-12-12|Correlate Gauntlet&microagent;OTLP labels|link sess|src/{agent-telemetry,server,route}.ts,docs/agents.md|maint|telem t|
|2026-12-12|GPU util,tab telemetry history&disconnect|load&dur|src/stats.ts,web/{telemetry,app}.ts,docs/telemetry.md|maint|3 suites|
|2026-12-12|Bulk action progress;queue cancel&retry|skip ok targets|web/{bulk,app}.ts,docs/operations.md|maint|bulk.test|
|2026-12-12|Paseo version&manage loopback forwards|local Paseo|src/{paseo,server}.ts,web/app.ts,docs/operations.md|maint|paseo&server|
|2026-12-12|Lazy-load Nomad dialog|wire budget|web/{index.html,app.ts,nomad.ts}|integ|assets.test|
|2026-12-12|Lazy-load bulk worker|off init page|web/{app,bulk}.ts|integ|assets&bulk|
|2026-12-12|Sort res;presets;queued prov w/ progress|fleet ops|src/{provisioning,server}.ts,web/{resources,provisioning,presets}.ts|maint|prov/res|
|2026-12-12|Session shells,artifacts&Paseo agent cnt|inspect|src/{artifacts,paseo,launch}.ts,docs/session-tools.md|maint|3 suites|
|2026-12-12|Search redacted logs&job timeline|trace req|src/{log-search,timeline}.ts,docs/log-search-and-timeline.md|maint|ops t|
|2026-12-12|Opt-in SQLite metric history&alerts|persisted|src/history.ts,web/history.ts,docs/metric-history.md|maint|hist/tel|
|2026-12-12|Reconcile docs;lazy optional controls|budget|README.md,THREAT_MODEL.md,web/{app.ts,index.html}|integ|Chrome,J21|
|2026-12-12|Sort disk/net rates;session/TTL budgets|bound ops|src/{launch-budget,server}.ts,web/resources.ts|maint|TTL/sort|
|2026-12-12|mTLS&scoped ACL token for managed Nomad catalogs|mutual auth|src/nomad.ts,docs/{nomad,THREAT_MODEL}.md|integ|TLS,verify|
|2026-12-12|Chromium E2E&screenshot walkthrough|E2E fleet/tools|tests/browser/,docs/browser-e2e.md,Makefile|—|browser,verify|
|2026-12-12|Doc&test NVIDIA GB10 w/ unavailable VRAM|unified mem|docs/telemetry.md,tests/{telemetry,history}.test.ts|—|spark2,tests|
|2026-12-12|Release 0.7.0|prov/tools/hist|package.json,CHANGELOG.md,SECURITY.md,THREAT_MODEL.md|rel|make verify|
|2026-12-12|Redesign fleet view&topology|scale readability|web/,tests/browser/run.py,tests/{hotpath-exact,ux}.test.ts|routes|Chrome,chk|
|2026-12-12|Profile views,charts,priority sort&k0s ref routes|obs vs expected|web/,tests/,THREAT_MODEL.md|lab|dash/Chrome|
|2026-12-12|Visual review:fleet,details&dialogs|topo/stale/tables|web/,tests/browser/run.py,tests/resources.test.ts|UI|Chrome 375-1440|
|2026-12-12|Release 0.8.0|profiles/charts|package.json,CHANGELOG.md,SECURITY.md,THREAT_MODEL.md|rel|verify,Chrome|
|2026-12-12|Workload views|focus on profile|web/,tests/,THREAT_MODEL.md|read|unit&browser|
|2026-12-12|Contextual fleet topology|group machines|web/,tests/browser/run.py|UI|Chrome walk|
|2026-12-12|Resizable panels|fold/kbd/pointer|web/{panes,lanes}.ts,tests/browser/run.py|UI|Chrome ptr/kbd|
|2026-12-12|Large fleet navigation|expand/keep sel|web/{lanes.ts,style.css},tests/browser/run.py|UI|69-host Chrome|
|2026-12-12|Dashboard folding|keep vals;pause|web/,tests/browser/run.py|read|Chrome&units|
|2026-12-12|Workload comparisons|sort&scan avg|web/profile-views.ts,tests/|agg|sort&Chrome|
|2026-12-12|Render worker triage|filter&frames|web/profile-views.ts,tests/browser/run.py|UI|Chrome render|
|2026-12-12|Doc&comment review|cut rep;doc gate|AGENTS.md,docs/,scripts/,src/,web/,tests/|docs|verify(JRE21)|
|2026-12-12|k0s paths|filter peer path|src/probes.ts,web/{app,profile-views}.ts|probe|probe&browser|
|2026-12-12|Profile layout review|21 responsive|web/{profile-views,panes,style.css},tests/browser/run.py|fix|Chrome,tsc|
|2026-12-12|Connection map|captions&counts|web/viz/,web/style.css,tests/topology.test.ts|UI|WebGL2&2D|
|2026-12-12|Machine navigation|restore focus|web/{app,lanes}.ts,tests/browser/run.py|focus|kbd&mobile|
|2026-12-12|Narrow machine view|wrap&touch|web/style.css,tests/browser/run.py|UI|Chrome 320/390|
|2026-12-12|Fleet telemetry|less work;dedup|src/{stats,collector,server}.ts,web/resources.ts|auth|rev/trace/bench|
|2026-12-12|Collector efficiency|DRM,req cnt,scans|src/{stats,gauntlet,metrics}.ts|telem|GPU,live,rev|
|2026-12-12|Recurring profile scans|idle SSH;rates|src/{collector,stats,server}.ts,web/{resources,profile-views}.ts|SSH|2-scan,SSH|
|2026-12-13|Faster workload views|indep;1-trip Paseo|web/{profile-views,app}.ts,src/{paseo,server}.ts|probe|delay/conc/rev|
|2026-12-13|Direct telemetry integration|tools w/o wrapper|tests/native-telemetry.ts,docs/agents.md|loop|3 rev,OTLP|
|2026-12-13|Java validator->Biome|pinned HTML/CSS|biome.json,package.json,web/index.html|User|make verify|
|2026-12-13|Biome->app&tests|catch bugs;null|defined.ts,src/,web/,tests/|User|verify&browser|
|2026-12-13|CI:depth 0,no tag cancel,arch,cache,uv/CHROMIUM|shallow;bad cache|ci.yml,Makefile,tests/browser/run.py|infra|YAML,rel,val|
|2026-12-12|buildPage longest-first;test-browser uv(pw 1.61)|order hash;127|src/page.ts,Makefile|build|2-path,verify|
|2026-12-12|Isolate history throws;keep prov err;log Nomad|resilience|src/{collector,provisioning,nomad}.ts|err|3 suites|
|2026-12-12|Unicode:NFC+fold,surrogate reject,UTF-8/BOM|normalization|src/{log-search,history,artifacts,nomad,paseo}.ts|uni|4 suites|
|2026-12-12|Biome defect rules(2 err+6 warn)|preset missed|biome.json,tests/release.test.ts|lint|solo,val,rel|
|2026-12-13|UX:reason+retry(logs/tl/prov),Paseo,labels,dl|op feedback|web/{operations,provisioning,paseo,artifacts,app}.ts|UX|ux,tsc,val|
|2026-12-12|Stop leaks:mint rid,rm profilesDir,bare spawn|token/path leak|src/{server,collector,copies}.ts,web/app.ts|sec|repro,chk/val|
|2026-12-13|Portability:probe py3/py;readlink/timeout|minimal hosts|src/{paseo,artifacts,desktop}.ts,browser/sortie|portability-rev|sh -n,tests|
|2026-12-12|Sync TM/SECURITY post-0.10:budgets,argv,COOP|omitted controls|docs/THREAT_MODEL.md,SECURITY.md|threat|rg,rel,val|
|2026-12-13|formatRate overflow&neg->null;avg;meter 0-100%|1024;Inf/NaN|web/{resources,telemetry,history,profile-views}.ts|num|res/tel,chk|
|2026-12-12|GPU scope trace rises from bottom like 2D|top clipped max|web/viz/gpu.ts|UI|viz,tsc,val|
|2026-12-13|Cancel Nomad tails&desktop/telem stderr readers|pinned pipe|src/{nomad,server,collector}.ts|life|nomad/coll|
|2026-12-12|Mark profilesDir&bare spawn **Breaking**;rm TM|lacked label|CHANGELOG.md,docs/THREAT_MODEL.md,edbf006|rel|rel,val|
|2026-12-13|JSON nesting bound&remote-JSON fuzzers|deep JSON stack|src/{redact,sortie,server}.ts,tests/fuzz-*-json*.ts|fuzz|600/3k,chk|
|2026-12-13|Strip sortie path in sshProbe;sync probes/fonts|leaked path|src/server.ts,docs/{THREAT_MODEL,features}.md|threat|missing-bin|
|2026-12-12|Sync route fuzz;sortieEnd cancel;log catch|drift;silent|src/{route,registry,sortie,copies,launch-budget,paseo}.ts|obs|4 suites|
|2026-12-12|Unify palette:login,series COLORS,flat,B612|orphan hex|src/loginpage.ts,web/{style.css,series,insights,history}.ts|identity-rev|7.94:1; not run in a browser|
|2026-12-13|CI:hash .bun-version,timeouts,SHELL_SCRIPTS,py|stale cache;hang|ci.yml,Makefile,tests/browser/run.py|infra|exit 2,verify|
|2026-12-12|Log error causes vs bare 502s/nulls|swallowed err|src/{nomad,server,artifacts}.ts,web/{paseo,resources}.ts|err|chk(603),val|
|2026-12-12|Preserve ttlSeconds in draft;config.example keys|wiped ttl|web/{app,presets}.ts,config.example|func|tsc,t604,val|
|2026-12-12|dmesg live title;preset ttlSeconds round-trip|stale;lost ttl|web/{app,presets}.ts,docs/provenance.md|UX|repro,chk/val|
|2026-12-13|Profile .trash/(32),fsync,SQLite WAL&backup()|unlink/WAL loss|src/{profiles,history}.ts,docs/recovery.md|dur|prof/hist,chk|
|2026-12-13|Pin transitive types overrides,UNLICENSED,NOTICE|ranges floated|package.json,bun.lock,NOTICE|deps|frozen,audit|
|2026-12-12|Anchor history grid at start;bad log instant->null|fall-back;throw|src/{history,log}.ts|time|NY 01:30,chk|
|2026-12-12|Sync TM/SECURITY post-fb8f180:logs,HTML,SQLite|docs lagged|docs/{THREAT_MODEL,provenance}.md,SECURITY.md,9c96b07|threat|rel,val,chk|
|2026-12-12|Idempotent terminalSlot;rm key;fix tests|neg active|src/provisioning.ts,web/nomad.ts,tests/idempotency.ts|conc|chk616|
|2026-12-13|Idempotent terminalSlot&provisionSlot(<=1x)|race >cap|src/{provisioning,server}.ts|conc|2->1,chk|
|2026-12-12|DST UTC ...Z timeline,zone clocks,pad trash|01:30;prune|src/{timeline,profiles}.ts,web/{history,insights,profile-views}.ts|DST|zdump,5t|
|2026-12-13|Doc MAX_MACHINES&_MAX_TTL_SECONDS|missing doc|README.md|docs|chk/val|
|2026-12-12|Gate skips named;CI steps named&timed|silent skip|tests/{desktop,probes,metrics,stats,spawn,profiles}.ts,ci.yml|gate|no-py3|
|2026-12-12|Drop Error stack in logs;timeout names cmd only|leaked path/argv|src/{log,log-search,sortie,server}.ts|sec|5 suites,chk|
|2026-12-12|A11y r4:styled confirm,silent Nomad,kbd,aria|modal;SR flood|web/{app,nomad,insights,profile-views}.ts|a11y|4(128),chk|
|2026-12-12|Profile trash:-2 same-instant;numeric prune|overwrite bug|src/profiles.ts|dur|red->green|
|2026-12-13|Ready line opt cfg;Nomad cause;README budgets|dropped cfg|src/{server,config}.ts,README.md|config-rev|repro,chk/val|
|2026-12-12|Shared drainStderr;rm JSON_COMPRESS;capture|dup readers|src/{spawn,collector,server,assets}.ts,capture-stderr.ts|slop|9(184)|
|2026-12-12|Clear filters clears profile;ask();retry|empty;conf|web/app.ts|UX|ux/a11y|
|2026-12-12|Offline --backup-history(0600);trash v1|no CLI;ovwr|src/{server,history,profiles}.ts,docs/recovery.md|rec|repro,chk|
|2026-12-12|Doc zstd19/gz9;insights 1x;skip hidden|lvl 6;15s|src/{server,assets}.ts,web/{app,nomad,provisioning}.ts|webperf-rev|4962B,625|
|2026-12-12|Seeded fuzzing readArtifacts&readNomad|unfuzzed|tests/fuzz-artifacts-nomad.test.ts|fuzz|20k,chk|
|2026-12-12|Pin pw==1.61.0;CI timing -e;trash test|float;exit|tests/browser/run.py,ci.yml,tests/{release,profiles}.ts|build|repro,chk|
|2026-12-13|Fail-fast HISTORY;reject empty Nomad;scrub OTLP|post-bind;leak|src/{history,nomad,server}.ts|config-rev|repro,4(34)|
|2026-12-12|Trash frozen-clock:seq>max,padded,newest-last|reused -2 bug|src/profiles.ts|dur|40-del v8..39|
|2026-12-12|Finite sessionAges/gpuReadout,mean,VRAM,bytes,pane;trash|NaN,1e308,>100,v<10,Number()|web/{insights,telemetry,app,panes}|mth|rep|
|2026-12-12|AGENTS:check-tools/deps,test-browser/sbom,OTLP,opt started,RFB port,sbom/drainStderr/.trash/logLine|Missing prereqs/sbom;wrong OTLP|AGENTS|rul|rel|
|2026-12-12|Mark errFields stack & sortie timeout Breaking;drop stack docs|Unmarked 0.10 breaks;stale docs|CL,SEC,TM|rel|rel|
|2026-12-12|GPU ribbon() tangent & history-canvas scale guards|Tangent>1e154->Inf;uncapped DPR|web/{viz/gpu,history}|gfx|tc|
|2026-12-12|A11y r5:aria-hidden GPU/lamps,viewport,describedby,sep px,toast 20s|Dup SR,!vp,hover,12s|web/*,src/loginpage|a11|chk|
|2026-12-12|Palette:login panel/hair,--magenta-hover,launch/preflight retry|Navy,raw hex,generic err|src/loginpage,web/{style.css,viz/model,app}|ui|chk|
|2026-12-13|MAX_FLEET_IDS cap TTL/readings;Nomad poll once;fuzz ""/wire budget|Unbounded;once:true leaked 5s|src/server,web/nomad|res|rep|
|2026-12-12|Defer web/telemetry off entry(ensureTelemetry+replay)|28.7K>28.5K gz;unused pre-pick|web/app|prf|27K|
|2026-12-13|--magenta/COLORS.magenta #b8a6ff->--route/#ff8a3d/#ffa14d|Generic lavender;misnamed|web/*,src/loginpage|lok|chk|
|2026-12-12|UX:launch reasons,Retry,Pull/Release busy,Nomad/History/empty/Reconnect|No reasons;unguarded|web/*|ux|tc|
|2026-12-12|watchHistory unparks collector;id-check profileProbe/Paseo|45s killed rejoined;key del|src/{server,paseo}|cnc|rep|
|2026-12-12|CI pins LC_ALL/TZ/SOURCE_DATE_EPOCH & make sbom both legs|Locale/clock flake;sbom uncalled|ci.yml,AGENTS,TM|inf|sbm|
|2026-12-12|journalScript run_start:grep\|head -n 1 vs grep -m 1|BusyBox rejects -m|src/gauntlet|prt|dsh|
|2026-12-12|Substring x-request-id scrub(session+OTLP)|Padded x<tok> bypassed|src/server|atz|rep|
|2026-12-12|Profile HTTP uses cfg.now trash;Nomad tasks/failures sort|Date.now() drift;key order|src/{server,nomad}|dst|rep|
|2026-12-12|CI shellcheck full-path ver;make sbom->check-deps|GITHUB_PATH deferred;51 NOASSERT|ci.yml,Makefile,AGENTS|inf|rep|
|2026-12-12|Sync TM/SEC b641837:substr rid,paseo/port,launch,OTLP|Stale exact rid;!paseo/port|TM,SEC|threat-model|chk|
|2026-12-12|CLI:help/ver reject extra(2);sbom/run.py usage;demo JSON|Extra->0;sbom --help|src/server,scripts/*,tests/*|cli|rep|
|2026-12-12|make verify+sbom;test-one names no-match & pre-install|verify missed sbom;raw dumps|Makefile,README,CONTRIB|ctr|ver|
|2026-12-12|ensureUsableDir NFC/NFD;drop maxlength;fatal BOM UTF-8|NFD split;UTF-16!=256B|src/{config,spawn,server},web/operations|enc|rep|
|2026-12-12|Full-gfx pixel asserts;GPU err->potato;history bitmap/setTransform|Blank;uncaught GPU;skew|tests/browser/run.py,web/{viz/gpu,history}|gfx|tc|
|2026-12-12|sbom codepoint sort(LC_ALL=C),lockfile guard,install --registry|localeCompare drift;partial|scripts/sbom,Makefile|bld|rep|
|2026-12-12|Docs:drop built GPU/SQLite/notif;n<2\|\|n%5==0;gates curl/audit/sc/CI/sbom|Shipped Planned;gates|docs/*,CONTRIB,README,web/insights|doc|chk|
|2026-12-12|OTLP accept/drop/dedup+warn+denials;telemetry_alerts_total;/healthz|Silent drops;!probe|src/*,TM,README|obs|rep|
|2026-12-12|Artifacts NFC/NFD+fsencode;drainStderr EOF;profile byte-cmp;sbom BOM|NFD 404;tail;lossy|src/{artifacts,spawn,profiles},scripts/sbom|enc|rep|
|2026-12-12|UX:openLaunch err visible;lanes/log/prov remedy;Submit job|Hidden err;dead-ends|web/*|ux|chk|
|2026-12-12|Keyed component update replays settled;bulk holds key/host|In-flight-only;retry 2x|src/server,web/app,TM|idp|rep|
|2026-12-12|Preload insights+deps low;400 font high;bulk err;history h|Waterfall;font prio;CLS|src/server,web/{index.html,app,history}|wir|chk|
|2026-12-12|collectOutput settles exited reject;backup unlinks O_EXCL;Paseo log|exited threw;torn backup|src/{spawn,history,server}|err|rep|
|2026-12-12|A11y r6:dialog focus;aria-invalid/describedby;sort;sep;FC;blink 3.2s|2.4.3/3.3.1/4.1.2|web/*,src/loginpage|a11|chk|
|2026-12-12|UX:ssh host required;Nomad Submit job/Close;wall desktops|Blank ssh server fail;bare|web/{index.html,app,nomad}|ux|rep|
|2026-12-12|Claim collector slot at spawn(onClaim/takeSlot);revive re-claims|Revive under-counted 256|src/{collector,server}|cnc|chk|
|2026-12-12|compareReading/sortResources:non-finite missing both ways|NaN/Inf sorted first vs n/a|web/{profile-views,resources}|tdd|chk|
|2026-12-12|Nomad fuzz !==undefined;UUID id;poll streams_live/output|Truthy "";flaky sleeps|tests/{fuzz-artifacts-nomad,log,server}|tst|chk|
|2026-12-12|OTLP caps:<=64 res,<=64 scope/res,<=1024 spans/req(MAX_REQUEST_*)|512K->3.6k->FIFO flood|src/agent-telemetry,TM,docs/agents|llm|rep|
|2026-12-12|Browser uv run:--no-sources --no-config --default-index=pypi|Ambient uv hijack|Makefile,tests/browser/run.py,docs/browser-e2e|bld|rel|
|2026-12-12|utf8ByteLengthCapped;LogSearch pre-fold;listProfiles bounded|Whole encode;3.9->.2s;FDs|src/{text,log-search,profiles}|prf|bnc|
|2026-12-12|Prefer br>zstd equal q(acceptedEncodings);negotiate login|br<zstd-19;login 3.3K raw|src/{assets,server},TM|prf|chk|
|2026-12-12|Drop @@events/SESSION_ID;PID_MAX->session;caps;fastSeries;torn pid|Dead;drift;fake comm|src/*|qal|rep|
|2026-12-12|Profile Checked uses ServerClock(Sampling.nowMs) vs Date()|Device clock skew/step|web/{profile-views,app}|tim|chk|
|2026-12-12|sessionEnv->childEnv;drop WAIT_MS;replaceLoneSurrogates->toWellFormed|Dup env/const/walk|src/{config,provisioning,text}|min|chk|
|2026-12-12|Streaming exited rejections settle;budget/provisioning errs|Bare exited leaked 256|src/*|err|rep|
|2026-12-12|Mark post-0.10 breaks Breaking;drop EOF bullet [0.2.0]|Nomad 202->200,quick_check,OTLP|CL|rel|rel|
|2026-12-12|Idempotent pull/prune/kill:10m ledger(fail frees,409);UI key;stubs|-|src/server,web/app,tests/fixtures,TM|-|-|
|2026-12-12|Sign-in favicon;full xterm ANSI palette;named Loading…|Default;VOODOO;bare|src/loginpage,web/*|ui|chk|
|2026-12-12|GET JSON no-cache+ETag 304;drop 700/Mono;preload telemetry;distro|no-store broke preloads|src/*,web/{index.html,app}|prf|chk|
|2026-12-12|NFC-fold lanes/disclosure;errFields cleans surrogates+throw String|NFD/NFC split;surrogates|web/{lanes,disclosure},src/log|enc|rep|
|2026-12-12|Keyed Nomad run/stop frees key on null(accepted-nothing)|Null replayed 404/502 10m|src/server,TM|idp|rep|
|2026-12-12|Gate GPU chunk on WebGPU/WebGL2;Vary on identity JSON/login|Incapable 1MB;cache poison|web/app,src/server,TM|prf|chk|
|2026-12-12|Pin Biome rules error(noExplicitAny/DoubleEquals/Undeclared+Bun)/warn|Unpinned info;Bun FP|biome.json,tests/release|lnt|chk|
|2026-12-12|UX:attach launch & preset import recovery;status/wall/guard|Closed dialog hid err|web/app|ux|chk|
|2026-12-12|Dedupe:digitField,trashDest,requireSessionId,aliases,publishViews|Dup scans/trash/throws|src/*,web/{app,bytes}|slp|tc|
|2026-12-12|Proc scanner 2>/dev/null;demo iso_or_die/now_epoch;run.py UTF-8|L-R redirect;empty iso|src/{desktop,paseo},scripts/demo-sortie,tests/browser|prt|dsh|
|2026-12-13|Mark deploy_key/keep/list Breaking;SBOM wx vs rm -f;TM 161417e|Unmarked breaks;wrong SBOM|CL,TM,66fbf31|sem|rel|
|-|First-paint:lazy potato,warm terminal chunk,xterm.css err|-|web/{app,term},src/server,AGENTS|prf|-|
|2026-12-13|Warm /xterm.css parallel to terminal chunk(warmDock+adopt)|Serial waterfall after 476KB|web/{app,term}|prf|chk|
|2026-12-13|routeOf PROFILE_ROUTE:65+ char names->/api/profiles/:name|64-char cap hid 400s as other|src/route|fnc|rep|
|2026-12-13|Nomad 8s deadline spans body(re-arm);GPU dispose partial|Stalled body;throw leaked GPU|src/nomad,web/viz/gpu|res|rep|
|2026-12-13|Pin Chromium uvx hint:--python 3.12.3 --isolated|Floated interpreter vs gate|tests/browser/run.py,docs/browser-e2e|bld|ast|
|2026-12-13|History 512-incident LRU;id-guarded collectors evict replay/idle|FIFO evicted active;pinned|src/{history,server}|res|rep|
|2026-12-13|GPU scope subscribes watchScale(unsub on dispose)|No scale invalidation|web/viz/{gpu,model}|gfx|rep|
|2026-12-13|Shared makeRenderer dispose removes r.domElement|partial dispose stranded canvas|web/viz/gpu|gfx|rep|
|2026-12-13|termArgv dmesg:plain dmesg fallback & silence -w stderr|BusyBox/BSD lack --follow/-w|src/termargv|prt|dsh|
|2026-12-13|Sync TM/SEC 8972e1b(11c):OTLP,fetch,400,verify-history,term,leafs,GPU|Lagged 11c|TM,SEC,ecd6d14,10bf70c|threat-model|tc|
|2026-12-13|Decode API segments+encode URLs;suggestedFlag NFC;invisible search|Id mismatch;U+200B|src/{server,cli,log-search},web/*|enc|rep|
|2026-12-13|make test-browser auto-installs pinned Chromium under .scratch/|First run needed manual uvx|Makefile,docs/browser-e2e|inf|rel|
|2026-12-13|CI Install shellcheck:${{ runner.os != 'Windows' }}|Bare if: risked skip|ci.yml|inf|rel|
|2026-12-13|Sign-in border --hair;trace3 true cyan-text midpoint|Orphan #62766a;off-mid trace3|src/loginpage,web/viz/model|identity-rev|chk|
|2026-12-13|test-browser Chromium gate checks both binaries(-print -quit)|Single find skipped partial|Makefile,docs/browser-e2e|repro-rev|rel|
|2026-12-13|Sync TM/SEC 8ad723b(41c):Host/Origin,comp,awk,profiles/Nomad/SBOM/OTLP/RFB|Lagged 41c|TM,SEC,bf3b4ad,2cbccc6,91f8f26|threat-model|chk|
|2026-12-13|Hidden provisioning polls idle;isolate test paths/ports|Redundant polls;host deps|web/provisioning|rel|ver|
|2026-12-13|Expose telemetry traces behind transparent rows|Keep shared canvas visible|web/style.css|sht|t|
|2026-12-13|Merge checkout action update|Align CI pin,test & TM|ci.yml,TM|rel|ver|
|2026-12-13|Release 0.11.0|Preserve breaking checks|package.json,CL,SEC,TM|usr|ver|
|2026-12-13|Redesign cockpit/sign-in,responsive branches,shots/fixtures|Group view;scannable|web/*,src/loginpage,tests/browser/*,docs/|ui|Chr|
|2026-12-13|Scope cramped-padding exception to web/index.html|Borderless KPI flagged|.impeccable/config.json,web/style.css|des|Chr|
|2026-12-13|Verify tagged changelog from HEAD|Post-release edits broke tag|tests/release,CL|rel|ver|
|2026-12-13|Release 0.12.0|Publish redesign & tag fix|package.json,SEC,TM,CL|rel|ver|
|2026-12-13|Fleet redesign:pane resize,filter reset,hidden-selection counts|Nav/topo/metrics split|web/*,src/loginpage,tests/browser/run.py|ui|Chr|
|2026-12-13|Responsive nav,group routes,bars,refresh,telemetry,sign-in|Trace->group,filter|web/*,src/loginpage,tests/browser/run.py|ui|Chr|
|2026-12-13|Release 0.13.0|Publish fleet redesign & nav|package.json,SEC,TM,CL|rel|ver|
|2026-12-18|macOS CI:rollback-journal;KERN_PROCARGS2;stderr;APFS/setsid|11 macos fails:WAL,!proc|src/{history,argv},scripts/demo-sortie,tests/*|ci|CI|
|2026-12-22|Review,UI,sortie 0.28.1,Bun 1.5 check/lint/fmt(drop tsc/Biome)|0.28.1;Bun 1.5;bugs|package.json,bun.lock,Makefile,ci.yml,src/*,web/*|usr|ver|
|2026-12-22|sortie 0.29.0:20m PULL_TIMEOUT_MS & 64MiB MAX_NOMAD_ALLOCS_BYTES|0.29 raised pull/allocs|src/{server,nomad},TM|usr|ver|
|2026-12-23|Bun 1.5 native APIs & AOT make build(dist/sortie-manager)|Drop Node/regex;AOT+zstd|src/*,scripts/{sbom,compile},Makefile,pkg.json|usr|bld|
|2026-12-23|Visual pass(320-2560px,200%,FC,both);lazy web/panels.css|Hub/clip;CSS budget|web/*,src/loginpage|usr|chk; not run, local uv and Python differ from the|
|2026-12-23|Release 0.14.0|Publish AOT,0.28/29,visual|package.json,SEC,TM,CL|rel|ver|
|2026-12-23|CSP/preload/copy,drop up,0.31+(boot/no-arg),test-browser/uv/docs|CSP icon;2x preload;up|launchlimits,src/*,web/*,scripts/*,Make,tests/*,docs/*|usr|ver|
|2026-12-23|Release 0.15.0|Publish 0.31+,CSP,browser|package.json,SEC,TM,CL|rel|ver|
|2026-12-23|Scrape accepts/strips OpenMetrics exemplars(EXEMPLAR)|gauntlet 1.66+;0.0.4 forbids|src/metrics|deploy-rev|exp|
|2026-12-23|Linear metric value/label parse(VALUE/VALUE_AT/parseSample)|Quadratic(16KB->1.5s)|src/metrics|deploy-rev|0.6|
|2026-12-23|Merge drops OOR float64 & __name__(inRange/fastSeries)|Failed scrape;OOR->null|src/metrics|deploy-rev|exp|
|2026-12-23|Label/HELP escapes to Prom 0.0.4(ESCAPED/render)|\r & \ rejected by expfmt|src/{promlabel,metrics}|deploy-rev|exp|
|2026-12-23|One family/metric;numeric bucket/quantile(families/sampleOrder)|Dup TYPE;+Inf/10<5|src/metrics|deploy-rev|exp|
|2026-12-23|Append merged fleet samples one-by-one vs spread|8 hosts RangeError ovf|src/metrics|deploy-rev|1M|
|2026-12-23|History cleanup before write(sample/disconnect) vs after|Cap blocked insert pre-clean|src/history|deploy-rev|fuz|
|2026-12-23|Stored disconnect suppresses restart only if no newer reading|Old disconnect masked recov|src/history|deploy-rev|rep|
|2026-12-23|Dangling history symlink fails historyConfig|Skipped missing->ELOOP|src/history|deploy-rev|rep|
|2026-12-23|verifyHistoryFile opens .db sans -wal immutable|WAL readonly made sidecars|src/history|deploy-rev|rep; not run here|
|2026-12-23|readNomad rejects case-variant dup job ID|Go fold ID/id->prod|src/nomad|deploy-rev|Go|
|2026-12-23|Fold OTLP span/parent/trace hex lowercase(hexId/ingest)|OTLP hex case-insensitive|src/agent-telemetry|deploy-rev|fuz|
|2026-12-23|Omit metric family emptied by bound check(render)|Left bare HELP/TYPE|src/metrics|deploy-rev|exp|
|2026-12-23|Linear redact:anchor,dotted gh*_,userless/@ URLs,quotes,+4 Auth,Bearer|Backtrack;ghs JWT|src/redact|l02|fuz|
|2026-12-23|collectOutput settles kill grace(-1/timedOut) if !exits|Unbounded exited leaked slot|src/spawn|l02|rep|
|2026-12-23|installGlobalErrorCapture handles process.stderr error|Async EPIPE exit 1 !stopAll|src/cli|l02|rep|
|2026-12-23|Reversal:pass XDG_CONFIG_HOME to sortie;strip SORTIE_MANAGER_*|sortie reads XDG cfg|src/{childenv,cli},SEC,TM,config.example|l02|rep|
|2026-12-23|Fix config.example note,profiles-dir comment,config temp dirs|Bad notes;leaked tmp|config.example,src/config,tests/config|l02|ok|
|2026-12-23|Unify redactedTail/Head(16Ki,skip unseen,unclosed quote)|5f03e40 4096 leaked/empty|src/redact|l02|fuz|
|2026-12-23|drainStderr +16Ki raw,redacted,holds unfinished word open|2048 dropped name;partial pw|src/spawn,SEC,TM|l02|fuz|
|2026-12-23|Redact JSON num singular cred;keep plural tokens & bool/null|SECRET_COLON ate tokens_per_s|src/redact|l02|fuz|
|2026-12-23|CLI_HELP adapts binary(sortie-manager) vs source(bun src/server.ts)|Binary named missing source|src/cli|l02|bin|
|2026-12-23|DedupLedger:any-age in-flight;drop settled op;TTL at settle|TTL double-ran;evicted|src/idempotency|srv|rep|
|2026-12-23|Replayed /ws/term components retry records no claim keys|Tokenless release freed claim|src/server|srv|rep|
|2026-12-23|DedupLedger.guarded checks caller key before running op|Op-first 409/wrong caller|src/idempotency|srv|fuz|
|2026-12-23|Closed launch/comp tab keeps PROVISION_RUNTIME_MS(vs 30s)+hb+pipes|30s broke rollback;hb|src/server,TM|srv|rep|
|2026-12-23|Expired-session POST /login refusal routes through finish|Bare skipped 4xx/log|src/server|srv|rep|
|2026-12-23|Launch terminal invalidates cached ls on exit pre-frame|Polled stale ls|src/server|srv|rep|
|2026-12-23|/ws/launch dedup tests await exit vs 200-300ms sleep|Load delayed exit->409|tests/idempotency|srv|rep|
|2026-12-23|Failed release restarts collector for open sockets(or closes)|Dropped->silent sockets|src/server|srv|rep|
|2026-12-23|stopAll kills process groups of running ssh probes|Detached probes orphaned|src/server,TM|srv|rep|
|2026-12-23|Test asserts refused request body cancels unfinished stream|Fuzz only fed closed|tests/fuzz-http-boundary|srv|mut|
|2026-12-23|server.ts bounded redactedTail(+4096) probes/desktop/logs/errs/comp|Cut-first leaked 11;8MiB|src/server,TM|srv|rep|
|2026-12-23|/ Permissions-Policy fullscreen/clipboard=(self);drop bt/cohort|=() broke tools;unknown|src/server,TM,SEC|crd|Chr|
|2026-12-23|Cross-transport/unkeyed launch tests await events(5s) vs sleeps|Late exit->409|tests/idempotency|srv|rep|
|2026-12-23|View-only desktop passes RFB handshake(3.3/3.7/3.8,None,ClientInit)|Rejected R->!thumbs|src/desktop,TM|usr|tc|
|2026-12-23|Desktop bash connector exits when either side closes|cat>&3 outlived VNC|src/desktop|usr|tc|
|2026-12-23|Desktop VNC -rfbport scan under zsh login shell|zsh !split $a->5901|src/desktop|usr|tc|
|2026-12-23|Probes trailing \n;indent @@ in run.log|Merged @@;diff hunks|src/probes|usr|tc|
|2026-12-23|Profile cards parse raw JSON first,then redact displayed|Line redact broke JSON|src/probes|usr|tc|
|2026-12-23|k0s probe skips own shell(kubelet/tailscaled)|ps matched self|src/probes|usr|tc|
|2026-12-23|k0s panel reports n/a for missing/unreadable data dir|ls err counted as 1|src/probes|usr|tc|
|2026-12-23|Process panels read COMMAND col from bare ps|BusyBox col 4 STAT|src/probes|usr|tc|
|2026-12-23|Redact telemetry err pre-UI & artifact err pre-tail(4096B)|Raw stderr/cut --token|src/{collector,artifacts},TM|usr|tc|
|2026-12-23|wsDesktopSend:-1 queues+delivers|said dropped(dup VNC)|src/desktopws.ts|usr|Bun1.5:65fr;tc|
|2026-12-23|desktop test:RFB;term keeps shell|hid 0.15 hang;flaked|t/server|R-srv|0.15/1.5s F>P|
|2026-12-23|server uses redact redactedTail/Head|dup copies;16K+end|src/server.ts+t,THREAT_MODEL|crd;srv|11-site+margin|
|2026-12-23|shutdown/rel:empty pidfile=none|pre-write pid 0(SIGKILL)|t/server|R-srv|0.3s F>P|
|2026-12-23|Paseo exited rejects on ready|load>400ms early stop|t/paseo|usr/R|paseo pass|
|2026-12-23|redact Paseo start err pre-256B|cut split URL @ pass|src/paseo.ts+t|usr/R|secret>redacted|
|2026-12-23|trash stamps follow newest .trash/|in-mem HWM back-clk|src/profiles.ts+t,THREAT_MODEL|R1L3|-100d F>P|
|2026-12-23|saveProfile rejects non-reg .sh|FIFO hung name ops|src/profiles.ts+t|R1L3|timeout>P|
|2026-12-23|launchArgv:LF/tab message,CRLF>LF|multiline ctrl reject|src/launch.ts+t,t/fuzz-launch|R1L3|F>P|
|2026-12-23|launchArgv resolves symlink profile|sortie ELOOP;env kept|src/launch.ts+t|R1L3|F>P;0.32|
|2026-12-23|parseSortieError fuzz+list race|ignored doc;save-only|t/{fuzz-sortie-error,profiles}|R1L3|mut F>P|
|2026-12-23|Paseo agents fuzz reqs null status|allowed cnt;sole test|t/fuzz-remote-json|R1L3|mut F>P|
|2026-12-23|/api/prune:--yes schema;req removed|0.32 prev;0.31 no --yes|src/{sortie,server}.ts,t/prune,4443e28|R1L3|F>P;0.31/32|
|2026-12-23|redact sortie stderr/log/out(4K)|pre-cut hid --token/@|src/{sortie,copies}.ts+t|R1L3|F>P;16M 50ms|
|2026-12-23|buildPage hashes ref'd chunks|reused entry>404|src/page.ts,t/assets,b6608ac,02a2b67,89a2fa3|R-pg|F>P|
|2026-12-23|drop dead font-rename/biome/note|woff2 early;sbom path|src/page.ts|R-pg|same SHA256|
|2026-12-23|/login hashchange;#signin-retry 44|hash-only;id 33px|src/loginpage.ts,t/assets,THREAT_MODEL|R-pg|Full/Plain;Chromium320|
|2026-12-23|drop unused profile-name/unsaved/h4|unreferenced in tree|web/{index.html,style.css}|R-pg|rg clean|
|2026-12-23|short topo;space-wrap;legend/TTL|141px ovf;320px split|web/{branches,style,insights}.css|R-pg|Cr 690/320|
|2026-12-23|fix overridden media rules+test|base beat toasts/44px|web/{style,branches,panels}.css,t/assets|R-pg|8>0;Cr|
|2026-12-23|CycloneDX 1.6 bom-ref/scopes|bomRef/dev failed|scripts/sbom.ts,t/release,THREAT_MODEL|tc/doc|errs 38>0|
|2026-12-23|check/verify reject args(2);2-way|args shell-lint(0)|package.json,t/release|tc/doc|0>2;F>P|
|2026-12-23|sync security/history/README docs|stale files/rules|SECURITY,README,docs/{THREAT_MODEL,metric-history}|tc/doc|F>P|
|2026-12-23|restore *.log & report .gitignore|_.log exposed tokens|git check-ignore server.log|tc/doc|1>0;rel|
|2026-12-23|doc dist/sortie-manager & build|clean hid bin;stale|Makefile,package.json|tc/doc|rel F>P|
|2026-12-23|align demo-sortie w/ sortie 0.32|wrong kinds/refs/Run|scripts/demo-sortie,sortie 0.32|tc/doc|cli F>P|
|2026-12-23|restate check/verify arg check|full check not run|package.json|tc/doc|rec bun ok|
|2026-12-23|THREAT_MODEL:except REST launch|queue replays fails|src/{provisioning,server,idempotency}.ts|tc/doc|2x replay|
|2026-12-23|README:XDG_CONFIG_HOME>sortie|reads XDG config|src/childenv.ts,sortie config.go,270cc49|tc/doc|src-checked|
|2026-12-23|walkthrough waits 30s peer totals|6 nodes>5s loaded|web/{profile-views,resources}.ts|tc/doc|ld 150 ok|
|2026-12-23|demo output test:8 nodes(was 200)|9x200>30s;8=all|t/cli,scripts/demo-sortie|tc/doc|30s>~4s|
|2026-12-23|preset trash dups(parseEntries),1600|reused 200/uniq gate|web/presets.ts+t|dlg|2 F>P|
|2026-12-23|Nomad:seq polls;noticeBad;drop snap|5s poll broke load/err|web/nomad.ts,t/{web-dialogs,fake-dom}|dlg|7 F>P|
|2026-12-23|Provisioning:diff status,err+retry|1s poll hid retry/foc|web/provisioning.ts,t/{web-dialogs,ux}|dlg|3 Full/Plain;Chromium|
|2026-12-23|Artifacts fixed;Preflight re-stale|close froze;reopen|web/{artifacts,doctor}.ts,t/web-dialogs|dlg|3 Full/Plain;Chromium|
|2026-12-23|Wall visible name;hist dropPeriod|WCAG 2.5.3;double .|web/{wall,history}.ts,t/{web-dialogs,a11y}|dlg|2 F>P|
|2026-12-23|Term dock:keep tab,focus,size open|picked last/hid;no sz|web/term.ts,t/{web-dock,a11y}|dlg|3 Full/Plain;Chromium|
|2026-12-23|Desktop own WS close,creds,focus|noVNC no err/pwd/clip|web/{desktop.ts,novnc.d.ts},t/web-dock|dlg|7 Full/Plain;Chromium|
|2026-12-23|GPU topo immediate paint,anim;-1|rebuild cleared;idle|web/viz/gpu.ts,t/viz|R1L8|63>0;F>P|
|2026-12-23|Plain topo:conn>outline>squares|per-node hid squares|web/viz/potato.ts,t/viz|R1L8|200-n F>P|
|2026-12-23|States ring/legend lamp;singular 1|>5th red;plural 1|web/insights.ts,t/dashboard|R1L8|3 F>P|
|2026-12-23|sampleMachine rejects empty WS|1011 read as valid n/a|web/resources.ts+t|R1L8|F>P|
|2026-12-23|Grouped topo lanes skips unchanged|tick rebuilt unseen|web/lanes.ts,t/dashboard|R1L8|2>1|
|2026-12-23|Unique focus keys;HTML chart stop|15s poll dropped 6+SVG|web/{insights,profile-views}.ts,t/dashboard|R1L8|2 F>P|
|2026-12-23|Drop unused Layout.local|unused since hubs|web/viz/model.ts,t/{viz,topology}|R1L8|no readers|
|2026-12-23|Keep dash scroll on same-view|poll re-attach reset|web/{insights,profile-views}.ts,t/dashboard|R1L8|60/90>0|
|2026-12-23|Dedupe redact-cut;compile;orphanMs|3 copies,2 leaked|src/{sortie,copies,artifacts,config}.ts,compile.ts|R1m|tc,v|
|2026-12-23|Release/pull/kill name node,keep|desel/drop/unnamed|web/app.ts,t/ux|R1L6|Full/Plain;Chromium|
|2026-12-23|Non-GET timeout 120s>21m|20m pull/10m upd fail|web/app.ts(ACTION_TIMEOUT_MS),t/ux|R1L6|Full/Plain;Chromium|
|2026-12-23|Pick clears cards;lamp;re-read|stale cards/lamp/Run|web/app.ts,t/ux|R1L6|Full/Plain;Chromium|
|2026-12-23|Launch<=127 frees key;nomadSubmits|10m 409;pruned nomad:|web/app.ts,t/{ux,idempotency},THREAT_MODEL|R1L6|Full/Plain;Chromium|
|2026-12-23|Hide missing gauntlet;tel;clr;tip|missing!=0;4 stale|web/app.ts,t/{ux,error-causes}|R1L6|Full/Plain;Chromium|
|2026-12-23|No toggle select() picked;>1 none|deselected;wrong tab|web/app.ts,t/ux|R1L6|Full/Plain;Chromium|
|2026-12-23|Launch blanks fields;Clone resets|stale name;draft cnt|web/app.ts,t/ux|R1L6|Full/Plain;Chromium|
|2026-12-23|Drop custom Enter on confirm|text+Enter beat Cancel|web/app.ts,t/ux|R1L6|Full/Plain;Chromium|
|2026-12-23|keepFocus re-enable;fleet keys|disable drops(2.4.3)|web/{dom,app}.ts,t/{dom-disclosure,ux}|R1L6|obs;Cr|
|2026-12-23|Drop role=region on 4 ul/ol|broke list ARIA(L09)|web/{index.html,app.ts},t/a11y|R1L6|Full/Plain;Chromium|
|2026-12-23|Add Cr races(5 race/focus cases)|bun test lacks DOM|t/browser/run.py(races)|R1L6|0.15 F>P|
|2026-12-23|Split 200-cap vs bad importRefusal|null both;bad hint|web/{presets,app}.ts,t/{presets,ux}|R1L6|F>P|
|2026-12-23|Dash focus post-wall,preventScroll|missed wall;scrolled|web/{app,dom}.ts,t/ux|R1L6|Full/Plain;Chromium|
|2026-12-23|Filter matches repo-less "no repo"|UI showed it,fold ""|web/app.ts(foldFields),t/ux|R1L6|Full/Plain;Chromium|
|2026-12-23|Sync kbd focus index to map|stuck on Plain(L08)|web/app.ts(publishViews),t/ux|R1L6|Full/Plain;Chromium|
|2026-12-23|races poll focus w/o telemetry|mock lacked psi>err|t/browser/run.py(races)|R1L6|e2e F>P|
|2026-12-23|Browser suite waits 60s tok/s|/api/gauntlet 5.7s|t/browser/run.py|R1m|e2e pass|
|2026-12-23|Linear parse padded SAMPLE/META|adj space O(n^2)|src/metrics.ts+t|R2|31s><1s|
|2026-12-23|THREAT_MODEL T3 R1 merge rules|only ts & HELP/TYPE|docs/THREAT_MODEL.md(T3)|R2|vs metrics|
|2026-12-23|Slow term WS keeps input(no pause)|ws.pause blocked ^C|src/server.ts+t,SECURITY|R2|4.25s>2ms|
|2026-12-23|Stop Paseo on fresh ls(status)|port leaked 1/16;409|src/{server,paseo}.ts,docs/THREAT_MODEL|R2|paseo F>P|
|2026-12-23|Desktop disconnect focuses pane|canvas gone>filter|web/desktop.ts,t/web-dock|R2|Full/Plain;Chromium|
|2026-12-23|Failed Nomad poll keeps log/select|5s fail cleared log|web/nomad.ts,t/web-dialogs|R2|F>P|
|2026-12-23|Empty wall Check again focuses|rebuild removed btn|web/wall.ts,t/web-dialogs|R2|Full/Plain;Chromium|
|2026-12-23|Held-snap Nomad test keeps select|poll kept sel masking|t/web-dialogs|R2|mut F>P|
|2026-12-23|Retried artifact list keeps focus|hiding retry lost foc|web/artifacts.ts,t/web-dialogs|R2|Full/Plain;Chromium|
|2026-12-23|redact withoutEscapes;metrics esc|ANSI split key/val|src/{redact,metrics}.ts,t/{fuzz-redact,spawn,probes}|R2|F>P;250k|
|2026-12-23|Detail sub in retry/defer gets full|resume(true) watch|src/collector.ts+t|R2|F>P|
|2026-12-23|Slow desktop WS keeps input;pipe|ws.pause blocked kbd|src/desktopws.ts,t/{desktop-backpressure,fuzz-desktopws}|R2|3.3s>1ms|
|2026-12-23|Drop 0.5s timeout Python bridge|aborted sendall VNC|src/desktop.ts+t|R2|8M 2.8>8|
|2026-12-23|Result post-ANSI;no stall pause|ANSI hid vals;no pause|src/{probes,desktopws,server}.ts,t/probes|R2m|F>P|
|2026-12-23|Drop dead launch check & 5th verb|native blocks;473B|web/app.ts,t/{ux,a11y}|R2|36K>35.6K|
|2026-12-23|Drop fleet resp only if newer shown|poll dropped launch|web/app.ts(refreshFleet),t/ux|R2|Full/Plain;Chromium|
|2026-12-23|Launch draft saves backend/profile|ssh reopened as grok|web/app.ts,t/ux|R2|Full/Plain;Chromium|
|2026-12-23|Probe keeps scroll & arrival focus|reset scroll;stole|web/app.ts(probe),t/ux|R2|Full/Plain;Chromium|
|2026-12-23|Keep opener focus+Save as preset|rebuilds killed opener|web/{dom,app}.ts,t/{dom-disclosure,ux}|R2|Full/Plain;Chromium|
|2026-12-23|Activity opens w/o toggle;focus|select toggled;lost|web/{app,alerts}.ts,t/alerts|R2|Full/Plain;Chromium|
|2026-12-23|Profile save/delete share key|sep keys replayed 10m|web/app.ts(saveProfile),t/idempotency|R2|F>P|
|2026-12-23|Boot test checks real fleet read|searched old await(-1)|t/ux|R2|mut F>P|
|2026-12-23|Expand races(6)+mock synth status|source-only;demo race|t/browser/run.py(races)|R2|e2e pass|
|2026-12-23|Unsolicited errs toast if busy|bg errs overwrote|web/app.ts,t/ux,run.py|R2|Full/Plain;Chromium 6/7|
|2026-12-23|Nomad submit & stop share key|sep keys replayed 10m|web/{nomad,app}.ts,t/{web-dialogs,idempotency}|R2m|F>P|
|2026-12-23|Python bridge loops os.write|partial broke RFB|src/desktop.ts+t|R3|2k>100k;6M|
|2026-12-23|Plural num reqs non-cred rest|keystore_password key|src/probes.ts(resultValue)+t,d69659a|R3|F>P|
|2026-12-23|Metrics family scans base once|f6dd01d 512K 4s>19ms|src/metrics.ts(families)+t|R3|3.6s><1s|
|2026-12-23|fastSeries tracks plain post-ren|duped exported_machine|src/metrics.ts(fastSeries)+t,e3450e5|R3|10/325>0|
|2026-12-23|Restore DB alerts only if history|log-only hid active|src/history.ts+t|R3|F>P|
|2026-12-23|Nomad logs strip ANSI/line(clean)|stripANSI ate OSC/90|src/nomad.ts+t,faeb43d|R3|F>P|
|2026-12-23|Previews/Nomad share withoutEscapes|whole stripANSI;doc|src/{redact,artifacts,nomad}.ts,t/artifacts,docs/recovery|R3m|F>P|
|2026-12-23|Plain topo kbd outline before sel|<=15px overlap hid|web/viz/{potato,gpu}.ts,t/viz|R2|F>P|
|2026-12-23|Fix warpRow note(1 stroke/Tel pad)|wrong double/app|web/viz/{model,potato}.ts,web/telemetry.ts|R2|1 stroke|
|2026-12-23|THREAT_MODEL:exact pkgs & nomad key|missing;wrong key|docs/THREAT_MODEL.md|R2|vs rel/act|
|2026-12-23|Doc races pass in browser-e2e.md|named profiles final|docs/browser-e2e.md|R2|vs run.py|
|2026-12-23|Walkthrough waits 60s/120s/30s|5-10s flaked vs 60s|t/browser/run.py|R2|6s-late F>P|
|2026-12-23|Drop dead forced-colors .topology|beaten by base rule|web/style.css,t/{a11y,assets}|R2|cascade F>P|
|2026-12-23|Clear prior launch status pre-run|success left old fail|web/app.ts(launchOnce),t/ux,run.py|R3|Full/Plain;Chromium|
|2026-12-23|Rebuilt disabled gets keepFocus|rebuilt proc rows|web/dom.ts(keepFocus),t/dom-disclosure|R3|Full/Plain;Chromium|
|2026-12-23|Launch names failed prof,keeps it|gauntlet overwrote|web/app.ts(openLaunch),t/ux,run.py,f8e4671|R3|Full/Plain;Chromium|
|2026-12-23|Good status read clears prior err|re-reads kept SSH err|web/app.ts(readStatus),t/ux,run.py,2d57f92|R3|Full/Plain;Chromium|
|2026-12-23|Rebuilt readings keeps sort/filt|fleet change reset|web/profile-views.ts,t/dashboard|R3|Full/Plain;Chromium|
|2026-12-23|refocus saves disabled for keepFoc|disabled filter lost|web/dom.ts,t/dom-disclosure|R3m|Full/Plain;Chromium|
|2026-12-23|Log desktop/term write fail once|queued 2x(250 warns)|src/server.ts(inputFailed)+t|R3|32fr 58>1|
|2026-12-23|MAX_HEAD_BYTES 512+16K;lin fontBase|16K 431 CJK;49s ReDoS|src/server.ts+t,THREAT_MODEL|R3|4k;<=0.34s|
|2026-12-23|404 for overlong /novnc/ module|Bun.file >4096B 500|src/server.ts+t|R3|5k 500>404|
|2026-12-23|withoutEscapes strips trailing SO/SI|tmux sgr0 0x0f split|src/redact.ts,t/fuzz-redact|R3|F>P;tput|
|2026-12-23|Redact skips flags,ops,Bearer,bslash|redacted tok not sec|src/redact.ts,t/fuzz-redact|R3|F>P;1.4M|
|2026-12-23|SECRET_ASSIGN quoted/bracket vals|missed quote(Ruby/Py)|src/redact.ts,t/fuzz-redact|R3m|F>P;128K|
|2026-12-23|Launch draft persists Keep the VM|only unpersisted(a03)|web/app.ts,t/ux,run.py,f8e4671|R3m|ux,e2e|
|2026-12-23|Nomad repopulates post-fail;err|896ff92 kept log open|web/nomad.ts,t/web-dialogs|R3|2 F>P+rand|
|2026-12-23|Paseo start/stop share focus key|disabled lost focus|web/paseo.ts,t/web-dialogs|R3|Full/Plain;Chromium|
|2026-12-23|Deleting preset focuses list|disabled lost focus|web/app.ts,t/ux,run.py|R3m|ux,e2e|
|2026-12-23|Trim [Unreleased] non-0.15(6/3)|unreleased regressions|CHANGELOG.md|R3|0.15 diff|
|2026-12-23|races wall/probe await signals|500ms sleep hid fail|t/browser/run.py(races)|R3|900ms F>P|
|2026-12-23|Drop ccb8d9c Nomad from Unreleased|from unreleased 896ff|CHANGELOG.md,896ff92|R3m|merge-base|
|2026-12-23|Nomad:null Stop/NS/Reg;Stop:false|nomad\|jq nulls broke|src/nomad.ts+t,t/fuzz-nomad,0c4af7d,bc2fe90|R4|F>P;2.1.1|
|2026-12-23|native-telemetry parses after --|probes pass -- (0.14)|t/native-telemetry.ts,b4d25c3|R4|±direct F>P|
|2026-12-23|agents.md:OTEL_PROMETHEUS_TOKEN off|gauntlet>=1.66 401s|docs/agents.md|R4|1.69 401/ok|
|2026-12-23|Non-review OTLP spans ignored|tool/model logged drop|src/{agent-telemetry,registry}.ts,t/agent-telemetry|R4m|4w>0;F>P|
|2026-12-23|Gauntlet:git GIT_OPTIONAL_LOCKS=0|30s poll index.lock|src/probes.ts+t|R4|F>P|
|2026-12-23|Failed git status:@@noworktree>n/a|empty clean in $HOME|src/probes.ts+t|R4|F>P(3)|
|2026-12-23|Run log probe emits final CR line|9MB CR>8MiB cut @@end|src/probes.ts+t|R4|F>P;9MB|
|2026-12-23|Kubelet/Nomad bypass http_proxy|loopback proxy 403|src/probes.ts+t|R4|F>P(curl/wg)|
|2026-12-23|Tailscale parses JSON from first {|version warn pre-JSON|src/probes.ts+t|R4|F>P|
|2026-12-23|Blender parses 5.0(Fra: 12 \|)/old|5.0 space stalled|src/probes.ts+t|R4|5.3.1 F>P|
|2026-12-23|Exclude NVMe path(nvme0c0n1) drv>0|Linux 6.8 doubled|src/stats.ts+t|R4|v6.8;F>P|
|2026-12-23|Gauntlet:git status --porcelain|--short obeyed branch|src/probes.ts+t|R4|ext F>P|
|2026-12-23|scrapeScript skips login proxy|1a549c1:proxied loopback->scrape_up 0|src/metrics.ts|r4m|t(curl/wget)|
|2026-12-23|launchCopy cap 256KiB->16MiB|256KiB log cut err JSON+warn|src/copies.ts|review|t+sortie0.31|
|2026-12-23|Refused save del partial .trash|copyFile cut backup;32x evicted|src/profiles.ts|review|t+tmpfs|
|2026-12-23|Redact keeps d[key]=val|c8ad50b hid idx vars;PHP/bash only|src/redact.ts(SECRET_ASSIGN)|review|t+6.5MLOC|
|2026-12-23|Redact Authz env/map/dict/\r\n|OTLP/Go/Py/JSON leaked(0.15)|src/redact.ts(SECRET_*HEADER)|review|t+perf|
|2026-12-23|Redact arglist/JSON/Secret ID|quoted --token,\nghp_,Nomad leaked|src/redact.ts(SECRET_QUOTED_FLAG/*)|review|10t+6.5M|
|2026-12-23|README lists all Bun .env* order|omitted .env.local/.<ENV>.local|README.md|r4m|Bun env|
|2026-12-23|Drop c34c1f7 from [Unreleased]|c8ad50b fault not in 0.15.0|CHANGELOG.md|r4m|git+rel|
|2026-12-23|Select visible=unfolded only|folded rows ticked/acted(<0.15)|web/app.ts(unfolded,syncBulk)|review|Chr 6->3+t|
|2026-12-23|Filter Esc announces shown cnt|said all shown w/ chip(<0.15)|web/app.ts(boot)|review|Chr 1/5+t|
|2026-12-23|Clone/preset show profile EIO|overwrote w/ "no longer offered"|web/app.ts(openLaunch,act,applyPreset)|review|Chr EIO+t|
|2026-12-23|Show failed fleet poll if none ok|15s/120s dropped non-latest errs|web/app.ts(refreshFleet)|review|Chr 120s+t|
|2026-12-23|Telemetry:never-opened vs closed|close after error hid open err|web/app.ts(watchStats)|review|Chr+t|
|2026-12-23|Hidden tab polls w/ Notify;err|1db9405 paused;denied silent|web/app.ts(boot,mountGraphics),web/alerts.ts(setNotify)|review|Chr+t|
|2026-12-23|Hold gfx mode in mem+storage|setItem fail->WebGL2;GPU fallback|web/app.ts(setMode,mountGraphics)|review|Chr+t|
|2026-12-24|Browser races tests 4 fleet bugs|ux.test.ts source-only|tests/browser/run.py(races),5a7837d|review|repro+e2e|
|2026-12-23|/ws/launch,/ws/term close 1008|1006 hid refusal;409 no exit|src/server.ts(refuse,refuseTerm),run.py,docs/THREAT_MODEL.md|r4m|e2e+t|
|2026-12-23|Refuse launch dir w/o +x by name|stat ok then spawn failed|src/launch.ts(existing)|review|patch t|
|2026-12-23|Idemp-key msgs end w/ key name|redact masked word after -key|src/server.ts|r4m|redact+t|
|2026-12-23|Sidebar status height+wrap paths|squeezed;528px@320px(a01)|web/style.css,run.py|r3|t+6 vp|
|2026-12-23|FC:thicker chip/tile/Gfx focus|state outline hid focus(2.4.7)|web/{style,branches}.css|r3|Chr px+t|
|2026-12-23|Drop dead code/lamp CSS+comment|unused selectors;stale doc|web/style.css|r3|15 Chr+t|
|2026-12-24|Viewport-wide w/ tabs;wrap dlg|12 tabs->2027px;underscores|web/style.css,run.py|r3|t+e2e|
|2026-12-24|Login URL stdout;keep SIG handler|reverts 2dd40d5;once cut cleanup|src/server.ts(main),src/cli.ts,README.md,docs/THREAT_MODEL.md|owner+r|32 sig+t|
|2026-12-24|Align sortie 0.33(f83c33e)+demo|demo/docs only matched 0.31|scripts/demo-sortie,README.md,AGENTS.md|owner+r|off 0.33+t|
|2026-12-24|Round GPU VRAM to whole MiB|AMD sysfs bytes showed <=8 dec|web/telemetry.ts(gpuReadout)|review|host GPU+t|
|2026-12-24|Full map bidi-isolates metric|RTL moved "13 tok/s" left|web/viz/gpu.ts(label)|review|Chr RTL+t|
|2026-12-24|Full map layers hub squares|shared depths merged hubs|web/viz/gpu.ts(rebuild)|review|Chr 12h+t|
|2026-12-24|layout multi-stack hubs+clip cap|1 stack=18->30-45+ clipped|web/viz/model.ts(layout,Layout.stack),web/viz/{gpu,potato}.ts|review|20-60h+t|
|2026-12-24|forced-color-adjust:none canvas|FC recolored plate,hid labels|web/viz/potato.ts(keepPalette),web/viz/gpu.ts(makeRenderer)|review|Chr FC+t|
|2026-12-24|Full charts miter joins(lim 4)|avg-dir bent/narrowed(29% loss)|web/viz/gpu.ts(ribbon,MITER_LIMIT)|review|4k trace+t|
|2026-12-23|Adopt xterm <style> sheet|CSP style-src blocked DOM term|web/term.ts(adoptXtermStyles)|review|Chr+t|
|2026-12-23|Term shows refusal;upd if open|exit -1 hid 1011;false running|web/term.ts(close)|review|srv 1006+t|
|2026-12-23|Dock fits viewport;scroll new tab|grid min-w->1695px w/ 12 tabs|web/panels.css,web/term.ts(addTab)|review|Chr 1280+t|
|2026-12-23|dropLog cancels Nomad log+btn|2/3 cancels left btn busy|web/nomad.ts(dropLog)|review|Chr held+t|
|2026-12-23|Artifacts disables ctrls pre-open|stale list dropped focus|web/artifacts.ts(openArtifacts)|review|Chr+t|
|2026-12-24|activate scrolls strip only|1450fa5 new-only;scrollIntoView|web/term.ts(activate),fake-dom.ts|r4(a09)|Chr 12t+t|
|2026-12-24|Inset strip/log rings;4px FC tab|overflow clipped;FC hid focus|web/panels.css|r4(a09)|Chr 2->4+t|
|2026-12-24|Move link/advancePhase->flow.ts|entry 36258B>36200B;Full-only|web/viz/{flow,model,gpu}.ts,AGENTS.md|r4m|35907B+t|
|2026-12-24|History evicts oldest 10m at cap|16 mach filled 65536p in 3.2d|src/history.ts(write,discard),docs/{metric-history,THREAT_MODEL}.md|r5|512B+fs+t|
|2026-12-24|Skip other session gauntlet runs|shared state/9464 leaked run|src/gauntlet.ts(otherSessionsRun,journalScript),src/metrics.ts(scrapeScript),docs/agents.md|r5|2x g1.69+t|
|2026-12-24|Dedup history cap in [Unreleased]|8094417 unreleased mid-state|CHANGELOG.md,c480d40|r5m|v0.15+t|
|2026-12-24|Redact stops before next cred|unq \r\n/nested ate 2nd(0.15)|src/redact.ts(WORD,NOT_INNER)|r5|10M+4.6M+t|
|2026-12-24|Redact sh trace/nomad plan/npm|'\'',cfg[pw],Env[TOK],_authToken|src/redact.ts(SHELL_QUOTED,SECRET_*)|r5|10M+5.7M+t|
|2026-12-24|Spawn tests:fake timers+high pid|300ms@216;pid 999998 SIGKILL|tests/{spawn,spawn-clocks,fuzz-spawn}.test.ts|r5|delay t|
|2026-12-24|Term caps backlog(BACKLOG_BYTES)|xterm >50MB threw,dropped tail|web/term.ts(put)|r5|71MB 0dr+t|
|2026-12-24|OTLP rejects foreign Origin 1st|cross-site POSTs DoS 10/m|src/server.ts(/api/otlp/v1/traces),docs/THREAT_MODEL.md|review|Chr 200+t|
|2026-12-24|Log/return sortie ls warns once|ls stderr dropped on exit 0|src/sortie.ts(sortieJSON),src/server.ts(lsFresh),docs/THREAT_MODEL.md|review|0.31/33+t|
|2026-12-24|Keep detach stderr warns in queue|deploy-key warn dropped on ok|src/provisioning.ts(list),src/server.ts,docs/THREAT_MODEL.md|review|f83c33e+t|
|2026-12-24|UI shows sortie ls warnings|warns only in API/log,not UI|web/app.ts(refreshFleet),web/index.html,run.py,AGENTS.md,SECURITY.md|r4m|e2e+size|
|2026-12-24|Redact keeps set/exit status N|preflight GH_TOKEN masked set|src/redact.ts(NOT_INNER)|r4m|gh.go+t|
|2026-12-24|Clone:custom=unknown;no path eq|sortie ls never prints path|web/app.ts(act),run.py|r5|0.31-33+t|
|2026-12-24|Empty checkout dir:"" -> n/a|imported sessions emit dir:""|web/app.ts(renderFacts),run.py|r5|0.31/33+t|
|2026-12-24|Launch term 1-127 frees key|retry advice hit 409 for 10m|src/server.ts,docs/THREAT_MODEL.md,web/app.ts|r5m(a06)|Chr+WS+t|
|2026-12-24|Demo collector keeps proc start|growing start hid from busiest|scripts/demo-sortie(collector)|r5m(a06)|1->5 prc+t|
|2026-12-24|Fix nomad.md btn+security URL|Submit->Submit job;404 link|docs/nomad.md|review|links+jq|
|2026-12-24|README:2nd sig waits;Bun .env|stale f740c4b;BUN_ENV/staging|README.md|review|6 env|
|2026-12-24|Docs:<7d history;own gauntlet|predated c480d40 & 614b1d6|docs/{recovery,features}.md|review|math+src|
|2026-12-24|TM review 4378cc9;§8;AGENTS|stale 0.15;missed id/614b1d6|docs/THREAT_MODEL.md,AGENTS.md,d857036,d4f67e6,8e81a61|review|audit+t|
|2026-12-24|Clean [Unreleased];XDG Breaking|merge dups;unrel tab;XDG cfg|CHANGELOG.md|review|vs 0.15+t|
|2026-12-24|Docs:OTLP rejects cross-site 1st|b53c65e missed security docs|AGENTS.md,SECURITY.md,docs/{agents,THREAT_MODEL}.md|review|vs src+t|
|2026-12-24|demo-sortie info/attach/ssh/art|6 term errs,502 art,503 budg|scripts/demo-sortie|r5|demo+gt+t|
|2026-12-24|Redact keeps KEY=VALUE/ssh-keygen|masked label hint & preflight|src/redact.ts(NOT_INNER,SECRET_FLAG)|r5m(a03)|3.9M fz+t|
|2026-12-24|Cap term a11y width;drop min-w:0|xterm overflow@390;e600893|web/panels.css,1450fa5|review|Chr 390+t|
|2026-12-24|Panel scroll-pad;map min-h 60%|sticky hid focus;map<=780px|web/style.css|review|Chr 0cov+t|
|2026-12-24|Nomad probe HTTPS+cert+ACL stdin|NOMAD_CA_B64 400d plain HTTP|src/probes.ts(nomadFetch),AGENTS.md,docs/THREAT_MODEL.md|r5|Nmd2.1+t|
|2026-12-24|Nomad node:config.NodeName/id|member.Name empty on clients|src/probes.ts(nomadCards),scripts/demo-sortie|r5|Nmd2.1+t|
|2026-12-24|Profile panel:n/a(no tmux sess)|reboot w/o exit-code=running|src/probes.ts(scriptRunLog,parseProbe)|r5|launch.sh+t|
|2026-12-24|Updates use timeout --foreground|GNU pgrp blocked Ctrl-C|src/components.ts|r5|PTY+t|
|2026-12-24|snapfuse/squashfuse=pseudo FS|LXC snapd FUSE 100%->alert|src/stats.ts(PSEUDO_FS)|r5|LXC df+t|
|2026-12-24|Blender probe uses profile.pid|first 5 blender mixed sess|src/probes.ts(probeScript)|r5|Bln5.3+t|
|2026-12-24|Fix c2440db row:no GNU in ash|BusyBox ash runs own timeout|docs/provenance.md|r5m|matrix|
|2026-12-24|Tests use until.ts;tiny sh queue|2-10s waits failed@load 190|tests/{server,server-cache,server-clock,idempotency}.test.ts|r5|load150|
|2026-12-24|Add # HELP machine_info metric|promtool check metrics exit 3|src/server.ts(fleetMetrics)|r5|t+gates|
|2026-12-24|Stopped streams log info ended|self-SIGKILL 137->error alert|src/server.ts(endStream,endOverdue,streamOutcome)|r5|3-case t|
|2026-12-24|Launch exit 130 frees idemp key|sortie 0.33 Ctrl-C=130 held|src/server.ts(/ws/launch),docs/THREAT_MODEL.md|r5|0.33+t|
|2026-12-24|Arm 10m kill only if child runs|sig-dead exitCode=null->pid|src/server.ts|r5|10m t|
|2026-12-24|UI "Launch cancelled."(130)+key|6555837 freed key;msg false|web/app.ts(launchOnce),run.py,docs/THREAT_MODEL.md|r5m(a01)|e2e+t|
|2026-12-24|Full viz frees old meshes next f|three.js leaked render objs|web/viz/gpu.ts(free,clear)|r5|56->7MB+t|
|2026-12-24|Full map FRAME_MS -1ms->30fps|33.3 vs 33.33 skipped->20fps|web/viz/gpu.ts(FRAME_MS)|r5|20->30+t|
|2026-12-24|Releasing:post-tag,GH rel;TM|0.16 walk:guards/GH release|CONTRIBUTING.md,docs/THREAT_MODEL.md,8fd1ab7|r5|dry-run|
|2026-12-24|[Unreleased]:3 Security,2 Intern|missed 0.15 leaks;no-op Chg|CHANGELOG.md,efd8813|r5|vs 0.15|
|2026-12-24|Fix doc drift across 5 guides|imports,cli,HOME,Bun,mac CI|AGENTS.md,CONTRIBUTING.md,docs/{THREAT_MODEL,browser-e2e,recovery}.md|r5|script|
|2026-12-24|races aborts held probes at end|2 late probes->CancelledError|tests/browser/run.py(races)|r5|e2e 0err|
|2026-12-24|Fix TM §1/§5+changelog 2nd-kill|dff46fb/b53c65e;30s not 10m|docs/THREAT_MODEL.md,CHANGELOG.md|r6|sock §1|
|2026-12-24|Drop stale launch exit comment|obsolete since 64d455e/6555837|src/server.ts|r6|t+gates|
|2026-12-24|History del workload(sess,at);1tx|PK scan/row on loop(0.10.0)|src/history.ts(discard,pruneWorkload,deleteWorkload)|r6|11s->12ms|
|2026-12-24|otherSessionsRun checks lockfile|buffered journal<=30m leaked|src/gauntlet.ts(otherSessionsRun)|r6|g1.69 7sh|
|2026-12-24|Journal reads .gauntlet.lock note|buffered=0 in-flight;fix glob|src/gauntlet.ts(journalScript,parseJournal)|r6|g1.69+fz; not run|
|2026-12-24|Lock note needs live PID;git 60s|killed stuck 1;git init 3-8s|src/gauntlet.ts(journalScript)|r6|3sh+2.6s|
|2026-12-24|Terms show 24-bit color in Plain|CSP blocked DOM inline style|web/term.ts(adoptXtermStyles),bc5963a|r5|btop 168c|
|2026-12-24|Fix DOM rev-video sel contrast|1.37:1->12.93:1;WebGL dark|web/term.ts(DOM_THEME)|r5|Chr px+t|
|2026-12-24|History/terms keep FC palette|FC erased term bgs;outer ring|web/panels.css|r5|Chr FC+t|
|2026-12-24|Hidden resized term keeps scroll|paused xterm isUserScrolling|web/term.ts(Dock.openTerm)|r5|Chr 6/6+t|
|2026-12-24|Default panel height in bounds|43%/42% broke 170/260 w/ dock|web/panes.ts(measure)|r5|Chr 0rd+t|
|2026-12-24|#fleet-warnings 6rem scroll+hide|many warns pushed list off|web/index.html,web/{branches,style}.css|r5|565->96+t|
|2026-12-24|Panel pad 16rem;unstick<=48rem|8.25rem missed 254px;0px dock|web/{style,branches}.css|r5|3 brwsr+t|
|2026-12-24|No join cancelled job;fix fuzz|cancel+resubmit 202;seeds|src/provisioning.ts(submit),docs/{fleet-provisioning,THREAT_MODEL}.md|r6|8x1500+t|
|2026-12-24|Fix flaky cli/profile-fuzz tests|jitter 3/200;guard 154/400|tests/{cli,fuzz-profiles}.test.ts|r6|400 seed|
|2026-12-24|Provisioning joined:true+UI msg|UI said "Submitted 1" on join|src/provisioning.ts(submit),src/server.ts,web/app.ts(queueLaunch),run.py,docs/THREAT_MODEL.md|r6|2-key+e2e|
|2026-12-24|404 chunk->reload;move errMessage|8 dialogs showed raw URL err|web/dom.ts(errMessage),web/app.ts,run.py|r6|8dlgs+sz|
|2026-12-24|Warn unsupported preset rendezv|tailcat on 0.31/32->default|web/app.ts(applyPreset),run.py|r6|e2e|
|2026-12-24|Launch form keeps draft on joined|cleared draft before resubmit|web/app.ts(queueLaunch),run.py|r6|2-tab+e2e|
|2026-12-24|Fix toast/reportLoadTiming docs|timers.ts;stale /api/perf|web/{alerts,app}.ts|r6|src chk|
|2026-12-24|Redact quoted curl -u;match quote|Cmd/trace leaked -u;dq '|src/redact.ts(SECRET_QUOTED_USER/FLAG,SECRET_CURL_USER,REDACT_HINT)|r6|143k+t|
|2026-12-24|Redact keeps exec:/no GH/unset|sortie errs lost words w/o gh|src/redact.ts(NOT_INNER),221c5a3,bd5aff2|r6|0.31/33+t|
|2026-12-24|Fix SECRET_JSON order docs+test|hid {"msg":"token: a","pw":..}|src/redact.ts|r6|24k abl+t|
|2026-12-24|Skip .mount_* AppImage FUSE|100% full FUSE->alert(0.15)|src/stats.ts(APPIMAGE_MOUNT)|r6|df 3sh+t|
|2026-12-24|Skip stacked net ifaces if others|2x counted veth/br/tun/VLAN|src/stats.ts(STACKED_IFACE,toMetrics)|r6|40->20MB|
|2026-12-24|Gauntlet probe skips other cfg|listed all host procs(0.15)|src/probes.ts(notOtherSessions)|r6|PIDns 4sh|
|2026-12-24|Cap run-log 100KB & result 1MB|>=4MB x2>8MB cap lost @@end|src/probes.ts(LOG_LINE_BYTES,RESULT_LINE_BYTES),c7c475b|r6|1/5/9MB+t|
|2026-12-24|Result card parses >2^53 BigInt|JSON float rounded >16 dig|src/probes.ts(exactInteger,resultValue)|r6|t+500k|
|2026-12-24|FS size=used+avail(df %);demo|differed from df ext4/btrfs|src/stats.ts(parseSample),scripts/demo-sortie|r6|ext4+btr|
|2026-12-24|View-only WS closes non-None VNC|filter hung Connecting+SSH|src/desktop.ts(handshake,viewOnlyFilter),src/server.ts,docs/THREAT_MODEL.md|r6|2t+Xvnc; not run against such a server|
|2026-12-24|Consolidate [Unreleased] 233->205|Breaking buried;dups;300px|CHANGELOG.md|r6|audit+t|
|2026-12-24|60s test timeouts;25 polls->until|23/401 >5s@busy;collector 5s|Makefile,package.json,CONTRIBUTING.md,16 tests/*.test.ts|r6|6s+18f|
|2026-12-24|TM check 95a4a6f;doc joined/lock|21 server commits since rev|docs/{THREAT_MODEL,fleet-provisioning,features}.md|r6|21 diffs|
|2026-12-24|Replace ps/hostname in tests|failed minimal Deb13/Fed43|tests/{collector,stats}.test.ts|r6|0/61 cnt|
|2026-12-24|fmt requires FILE=;no tree-wide|tree fmt hit 203 files+gates|package.json,Makefile,AGENTS.md,tests/release.test.ts|r6|cnt+tmp|
|2026-12-24|Add notOtherSessions/.lock AGENTS|added 69c0342/6742f55|AGENTS.md|r6|${id} chk|
|2026-12-24|In-flight=0 dead PID;lane+dir cnt|killed left lanes;resume/dirs|src/gauntlet.ts(journalScript,parseJournal)|r7|g1.69:0+t|
|2026-12-24|Fetch Nomad allocs concurrently|frozen client 4-wide->8s x N|src/nomad.ts(nomad)|r7|28->8.1s|
|2026-12-24|Lock note:exact match then prefix|120c prefix overcounted|src/gauntlet.ts(parseJournal),214e383|r7|t:3->2|
|2026-12-24|exercise measures name via list|refresh detached->width 0|tests/browser/run.py(exercise)|r7|shot 150|
|2026-12-24|TCP sockets sum sockstat+6|sockstat IPv4-only;corrupt=null|src/stats.ts(PROC_FILES,parseSample),docs/features.md|r6|ss 454+t|
|2026-12-24|Cap status 6rem & release 40dvh|120 sess hid title;4->1 rule|web/branches.css,web/index.html|r6|Chr 120+t|
|2026-12-24|Panel+3px;3px pad;inset rings|scroll clipped 3px focus rings|web/branches.css|r6|0/146+e2e|
|2026-12-24|Cap wall tile width to card|minmax(15rem) overflow@32px|web/insights.css|r6|545->480|
|2026-12-24|Result card reads metrics+GB 1st|bench/GB nest under metrics|src/probes.ts(resultCard),scripts/demo-sortie,7a2bee3|r7|bench.py|
|2026-12-24|Exclude vlan*/macv* net ifaces|64df7fd missed vlan10/macvtap0|src/stats.ts(STACKED_IFACE)|r7|40->20MB|
|2026-12-24|iso9660=pseudo FS (keep UDF)|ro 100% ISOs raised disk alert|src/stats.ts(PSEUDO_FS)|r7|VM df+t|
|2026-12-24|Drop missing timeout in Paseo doc|d32eec4 lists agents w/o it|docs/session-tools.md|r7|paseoPrb|
|2026-12-24|Tailscale peers only if Running|stale peers after down/expiry|src/probes.ts(tailscaleCard)|r7|ts+hs+t|
|2026-12-24|Tailscale 2MB cut (was 400KB dd)|>=300 peers broke JSON;dd 1B/sys|src/probes.ts,tests/probes|rev7|400p sh/BB,test|
|2026-12-24|Space ok in abs SORTIE_MANAGER_SORTIE|demo $PWD w/ space exited 2|src/config.ts,tests/config|rev7|demo+tests|
|2026-12-24|Port cookie sortie_manager_<port>|1 cookie/host logged out 2nd port|src/server.ts,docs/TM,SEC|rev7|test,2-srv|
|2026-12-24|SSH_MAX_WAITING 512->1024|264+ hosts dropped metrics|src/server.ts,docs/TM|rev7|mock 500h:0|
|2026-12-24|Coalesce test waits update end|Gate leaked claim 90s|tests/idempotency.test.ts|rev7|2s delay(40)|
|2026-12-24|T1:other localhost port gets cookie|Browser sends cookie all ports|docs/THREAT_MODEL.md|rev7|Cr:bad origin|
|2026-12-24|Log bad-name skipped .sh profiles|Invalid names silently omitted|src/profiles.ts,tests/profiles|rev7|routes,test|
|2026-12-24|Launch cap 10m->65m;heartbeat key|10m kill leaked VM/key(1h+2m)|src/{provisioning,server}.ts|rev7|run.go,tests|
|2026-12-24|sortie info warn refuses launch|Post-0.33 corrupt undercount|src/server.ts,tests/budget,0c9dcee|rev7|200->503|
|2026-12-24|Topology reads menu view on draw|FF/Cr restore lacked change|web/lanes.ts,tests/dashboard|rev7|FF/Cr,test|
|2026-12-24|Plain gfx fills canvas panel bg|Print white bg hid light text|web/viz/potato.ts,tests/viz|rev7|Cr PDF,test|
|2026-12-24|Delay term WS close till msg/2s|FF162 dropped output+exit|src/server.ts,tests/server|rev6|32 WS FF/WK/Cr|
|2026-12-24|Patch xterm WIDE_EMOJI=2(-26 flags)|Unicode6 w=1 vs glibc w=2|web/term.ts,tests/web-dock|rev6|tmux/vim,E2E|
|2026-12-24|Forward insertText w/o keydown|screenReaderMode dropped text|web/term.ts,tests/web-dock|rev6|Cr/WK/FF,E2E|
|2026-12-24|Defer metrics while proc btn held|Rebuild ate End click|web/app.ts,tests/ux|rev7|Cr mouse+Space|
|2026-12-24|select() stops wall previews|Left preview WS open <=15s|web/app.ts,tests/ux|rev7|Cr:3->0 WS|
|2026-12-24|#fleet-count status;toast atomic=false|Silent outage;re-read toasts|web/{index.html,app.ts}|rev7|Cr live-region|
|2026-12-24|Keep pull/release status on select|Disabled btns lost reason|web/app.ts,tests/ux|rev7|Cr pull+switch|
|2026-12-24|Unnamed row:owner/repo;act weekday|Colliding repos;multi-day log|web/{app,alerts}.ts|rev7|Cr 1440/390|
|2026-12-24|SSH Clone warns missing SSH user|sortie ls strips user@|web/app.ts,tests/ux|rev7|arg mock|
|2026-12-24|Unopened desktop WS blames manager|Expired session blamed VNC|web/desktop.ts,tests/dock|rev7|Cr expired|
|2026-12-24|Rel 0.16.0|rev fixes;break:XDG,stdout login|pkg,SEC,TM,CL,832c306|rel|verify,E2E,tag|
|2026-12-24|Pin uv 0.13.15->0.14.0|Latest uv across repos|.tool-versions,tests/*|pin|release,verify|
|2026-12-24|macOS CI:cut NL,no WAL,fork sync|Run 51477735140:BSD/-wal/race|src/{probes,history}.ts,6445cd1|own|cut test; not run on macOS yet: that needs a push|
|2026-12-24|Term >=4.5:1 contrast,real font,close|Blue/cyan 1:1;min-font;DOM inv|web/term.ts,tests/*|own|Cr+tests|
|2026-12-24|Poll waits <=2s(released) on press|Rebuild mid-press ate clicks|web/{timers,app}.ts,tests/*|own|Cr,E2E|
|2026-12-24|Page:bookmarks,gfx-lost,wrap,print|10/45 print,2199px card|web/{app,history}.ts,branches|own|E2E(revert)|
|2026-12-24|Move downloadPresets/trashLost|Entry 10B under 36,200B|web/{presets,app}.ts|own|36,058B|
|2026-12-24|Uptime test accepts plain 0|Sub-0.5us rounds to 0|tests/log.test.ts|own|loop+test|
|2026-12-25|Support sortie 0.31–0.36;demo 0.36|0.33.1–0.36 schema unchanged|README,demo-sortie,server,a6a4b8e,72d9bd5|own|0.36 ls/info|
|2026-12-25|Desktop scans VNC 5900–5999|sortie 0.34/Xvnc omits -rfbport|src/desktop.ts,tests/desktop|own|Xvnc :87|
|2026-12-25|Clone uses profile_name+name warn|sortie 0.36 dropped custom|web/app.ts,tests/*|own|E2E both|
|2026-12-25|Logo links to start page in-page|Home nav w/o closing terms|web/{index.html,app,style}|own|E2E,budget|
|2026-12-25|E2E waits launch close pre-reload|Async close raced Escape|tests/browser/run.py|own|2/12->0/12|
|2026-12-25|Rel 0.17.0|sortie 0.34–0.36,logo,macOS/UI|pkg,SEC,TM,CL,54426bf|rel|verify,CI,tag|
|2026-12-25|Adv rev1:budget/stop/Paseo/UI;lazy Profiles|Audit;entry 34B under cap|src/*,web/*,tests/*|own|verify,35.1KB|
|2026-12-25|Adv rev data:redact,DB lock/1-tx,4KB msg|fd close drops SQLite locks|src/{redact,history,launch}|own|verify,locks|
|2026-12-25|Adv rev srv:key pre-budget,SIGHUP,port-80|Double launch;tty leak;no :80|src/{server,loginpage,assets}|own|verify,pty|
|2026-12-25|Adv rev remote:timed df,composefs,uid,Py3.6|Hung statfs;exe link;scandir|src/{stats,paseo,artifacts}|own|verify,10 pre|
|2026-12-25|Adv rev page:--force ref,machinestate,IME|Lost!=unpushed;notif tag|machinestate.ts,web/*|own|verify,19 pre|
|2026-12-25|Adv rev term/dlg:desktop kbd,Nomad tail,MAX|noVNC trap;16KiB head;gaps|web/*,src/{nomad,history}|own|verify,14 pre|
|2026-12-25|Visual rev1:colors,n/a age(duration.ts),print|0 age broke no-zero rule|duration.ts,web/*,tests/*|own|verify,shots|
|2026-12-25|Visual rev2:profile names,exited N,bulk sep|IDs vs repo;ambiguous 0|web/{dashboard,app}.ts,*.css|own|verify(1416)|
|2026-12-25|Adv rev2 srv:SIGTERM,scrape up,keys,no TZ|SIGTERM rollback;45s dead SSH|src/*,web/*,Makefile,tests/*|own|verify,pre|
|2026-12-25|Adv rev2 page:--force 502/1,keep empty,focus|Timeout!=unpushed;empty|web/{app,paseo,profiles}.ts|own|verify,E2E|
|2026-12-25|Adv rev2 dlg:phys-key exit,dock,weighted AVG|XKB ISO_Next_Group;AVG|web/{desktop,term,history}|own|verify,pre|
|2026-12-25|Adv rev2 map/CSS:joint sq,rem,tip,print/fc|1-stack;12px;sheet order|web/viz/*,web/*.css,DESIGN|own|verify,E2E|
|2026-12-25|Move presets->lazy web/launch-presets.ts|Entry 60B under 34.9KB|web/{launch-presets,app}.ts|own|verify,E2E|
|2026-12-25|Adv rev3 launch:drop compose=,ssh host,prune|compose down;provider host|web/app.ts,src/sortie.ts,72d9bd5|own|gate,E2E|
|2026-12-25|Adv rev3 telemetry:bg df cap,skip stuck/veth|D-state df hung FUSE;veth|src/stats.ts,web/telemetry|own|FUSE:9 vs 1|
|2026-12-25|Adv rev3 page:Preflight open,focus,Try again|Prefill=typed;dropped #token|web/{app,lanes,wall},login|own|E2E,gate|
|2026-12-25|Adv rev3 docs:0.33.1 rollback,HUP,sid 1st|Docs overclaimed vs code|README,docs/*,src/cli.ts,40eb893,0a5cb0e|own|tags,audit|
|2026-12-25|Adv rev4 srv:budget log,SSH queue,expired ls|False log;blamed bin;dup|src/{launch-budget,server}|mnt|tests pre|
|2026-12-25|Adv rev4 page:held Enter,409 msg,clear rate|Repeat clicked btn;409|web/{app,dom,term}.ts|mnt|E2E,dock|
|2026-12-25|Adv rev4 remote:YAML redact,child df,no-ps|Key=val;orphan df zombie|src/{redact,stats,probes}|mnt|tests,PID-ns|
|2026-12-25|Form-label launch errs;log search more|Raw labels[0];"100" >100|src/{launch,log-search}.ts|mnt|gate,100/101|
|2026-12-25|Design brand:32u mark,login/refused,banner|3-slope blurry;1-line err|src/{loginpage,cli},docs/*|mnt|tests,390-1920|
|2026-12-25|Design frame:header/list,state shapes,shared|Color-only;6x dup repo|web/{app,rows,dom},*.css|mnt|tests,390-1920|
|2026-12-25|Design panels:start/workloads/hist playhead|Equal cards;table hid fails|web/{insights,instrument,hist}|mnt|E2E+60px|
|2026-12-25|Design dlgs/dock/toasts;launch checklist|Inconsistent chrome;hid err|web/{dialog,term},panels.css|mnt|dlgs+E2E|
|2026-12-25|Design machine:state,troubles,grouped acts|14 equal btns;split chart|web/{machine,telemetry},*.css|mnt|browser|
|2026-12-25|Scope lazy CSS;print/icon;sortie msg not JSON|CSS leak;print inv;raw JSON|web/*.css,src/server.ts|mnt|scope,PDF|
|2026-12-25|Design map/charts:airways tok/s,axes,parity|Tiles dup'd list;no axes|web/viz/*,web/lanes.ts|mnt|6/40/200,E2E|
|2026-12-25|Rev5 srv/login:sleep session,no-JS,doc prune|perf.now() paused in sleep|src/{clock,server,loginpage}|mnt|tests,22 sz|
|2026-12-25|Rev5 page:16 fixes(vanished run,Pull stopped)|sortie pull needs SSH|web/{app,machine,telemetry}|mnt|tests,races|
|2026-12-25|Rev5 map:fixed ht,picked name,hits,CSS|Pick shrank;8/8 200h miss|web/{lanes,panes},viz/*|mnt|1508,E2E|
|2026-12-25|Text pass:trim src/ comments,TM(280->47KB)|Unslop;~25 false claims|src/*.ts,SEC,docs/*|mnt|JS eq,<60s|
|2026-12-25|Rewrite finds:redact metric,>4KiB clip,mem|Comments overclaimed|src/{metrics,desktop,stats}|mnt|new tests|
|2026-12-25|Design launch/queue:keep open,Queue,zones|Closed fast;3/6 Submitted|web/{app,launch,queue,term}|mnt|gate+E2E|
|2026-12-25|Design start/boards:6h tok/s,1 tbl/workload|No history;red busy CPU|trend.ts,pct.ts,web/*|mnt|gate+E2E|
|2026-12-25|Design machine:charts above fold,0 shift|Below 1440x900;shifted|web/{machine,telemetry,time}|mnt|E2E fold|
|2026-12-25|Fix 7 fuzz checks;SBOM browser;44px touch|Vacuous checks;r5 tail|tests/fuzz-*,scripts/sbom.ts|mnt|fuzz+touch|
|2026-12-25|Plain-English rewrite all UI/docs/comments|User:unslop/humanize all|README,AGENTS,docs/*,src/*,web/*|req|gate,E2E,grep|
|2026-12-25|200% phone,notice pane,7 map fixes(elide/cap)|Phone clip;1024x768;7 bugs|web/{app,lanes,panes},viz/*|mnt|verify,E2E|
|2026-12-25|Rel 0.18.0|Redesign,adv rev;break:/metrics|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-25|Srv perf:defer comm,netdev,FrameSplitter,wait -n|Per-PID NFC;O(N²) CR;storms|src/*,tests/*|mnt|suites,lint|
|2026-12-25|Srv HTTP/SQLite/Nomad:watchHist,memo,cached stmts|Watch stall;double-buf;churn|src/{server,history,nomad}|mnt|suites,lint|
|2026-12-25|Web perf:immutable runs,memo+rAF,bsearch,pause|Stale memo;O(N²);hidden GPU|web/*,web/viz/*,tests/*|mnt|suites,budget|
|2026-12-25|Rel 0.18.1|Srv/remote/web perf/idle/dedup|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-25|Wave3 perf+macOS SIGHUP:hangupIgnored,Int32 ring|macOS ps no sigignore;dups|src/{server,gauntlet,metrics}|mnt|suites,lint|
|2026-12-25|Rel 0.18.2|Hot-path,macOS SIGHUP,cleanup|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-25|Wave4 perf:ProcsTable,scanLabels,back @@reviews|Per-PID Map;dup scans;boiler|src/{stats,metrics,server},web/*|mnt|1.22/1.68x|
|2026-12-25|Rel 0.18.3|ProcsTable,scanLabels,helpers|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-25|Read SIGHUP via bun:ffi sigaction(non-Linux)|macOS posix_spawn reset HUP|src/server.ts,tests/cli|mnt|verify,build|
|2026-12-25|Rel 0.18.4|macOS in-process sigaction(SIGHUP)|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-25|Wave5/6:0-regex(4-6x),1-awk(13->1),INDEXED(1510x),WeakMap|Regex;13 forks;SCAN;thrash|instant,invisible,src/*,web/*|mnt|31 suites,sh|
|2026-12-25|Rel 0.18.5|Wave5/6 leaf/1-awk/indexed perf|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-25|Rel 0.19.0|Minor rollup 0.18.1–0.18.5|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-25|GH release:Bun 1.5 AOT(linux/darwin),SBOM,sha|Native AOT;had source only|.github/workflows/release.yml|req|v0.19.0 run|
|2026-12-25|Show sortie+managerVersion top-left(/api/meta)|User:both versions top left|src/server.ts,web/app.ts|req|verify|
|2026-12-25|Rel 0.19.1|Dual header versions & AOT workflow|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-26|Lazy Win2K theme(win2kcss 0.3.1,#theme-toggle)|Req;upstreamed disclosure/kbd|web/win2k/*,web/win2k.{ts,css}|req|verify,Cr|
|2026-12-26|Vendor win2kcss->0.4.0|Latest(padding,balloon/icon)|web/win2k/*,win2k.css,NOTICE|req|verify,Cr|
|2026-12-26|Win2K nitpicks+win2kcss->0.4.2|option:checked;scope/logs/360px|web/win2k/*,web/{win2k,style}.css,43ff5cf|req|verify,Cr 16v|
|2026-12-26|Win2K pass2+win2kcss->0.5.1|aria-sort;base-select,mobile|web/win2k/*,win2k.css,NOTICE,7bcf442|req|verify,Cr p2|
|2026-12-26|Win2K pass3:failed/stopped,History,print,fc|Row spec,print ink,fc,History|web/win2k.css|req|verify,Cr 45h|
|2026-12-26|sortie 0.37–0.39:IPv6 VNC,hold,pause/rename/usage|Latest sortie changelog parity|src/*,web/*,demo-sortie,tests/*|req|verify,E2E|
|2026-12-26|win2kcss->0.10.1;--win2k-progress blocks|Public tokens & btn spec|web/win2k/*,win2k.css|req|verify|
|2026-12-26|Rel 0.20.0|Win2K(0.10.1),sortie 0.37–0.39|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-26|win2kcss->0.10.0(0.8–0.10 tokens)+adapt CSS|Drop --_*;public tokens;fc|web/win2k/*,win2k.css,NOTICE,c7d242b,0c490dc,c66243c|req|verify,5-br|
|2026-12-26|WebUI 0-delay:no trans,contain,warm,O(1),0 reflow|Req:<50ns;CDP stalls/reflows|web/*,web/viz/*,web/*.css|req|verify,E2E|
|2026-12-26|Win2K/XP TaskMgr graphs(both)+Win2K fixes|Req:TaskMgr graphs & eyesores|web/viz/*,web/{history,app}|req|verify,E2E|
|2026-12-26|Rel 0.21.0|Win2K TaskMgr graphs,condensed docs|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-26|Experimental Flight deck(/flight Rust+egui+wgpu)|<50ns core,3D+charts,ws/term|flight/,scripts/flight.ts,server|mnt|cargo,Cr,lint|
|2026-12-26|win2kcss->0.12.1(core+displays+native)+comps|graph-grid,LEDs,MMC,panes,wall|web/win2k/*,web/win2k.{ts,css},77bfec4,2851b17|req|verify,Cr|
|2026-12-26|Rel 0.22.0|win2kcss 0.12.1 & Flight deck|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-27|win2kcss->0.14.0(:where() zero-spec)+win2k.css|Drop :disabled²,InfoTip,hdrs|web/win2k/*,win2k.css|req|verify,Cr|
|2026-12-27|Rel 0.24.0|Flight frametime opts & win2k 0.14|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-26|Harden Flight deck(10-lens review)|cache/CSP,WS/401,term,GL2/WGSL|flight/,scripts/flight.ts,server|rev|cargo,Cr,ver|
|2026-12-26|Rel 0.22.1|Harden Flight deck & /flight|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-26|Commit flight/dist/ & embed in AOT binary|/flight works w/o Rust/WASM|flight/dist/*,src/embedded.ts|req|build,verify|
|2026-12-26|Rel 0.22.2|Prebuilt flight/dist/ in AOT binary|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-27|Flight parity:Launch/Queue/Profiles/Logs/Hist/Nomad|Req:finish all WASM UI|flight/src/*,flight/dist/*|req|cargo,Cr,ver|
|2026-12-27|Flight dlgs via Core::apply(<50ns/23),presets,bulk|Req:WASM parity,<50ns clicks|flight/src/{core,dialogs,app}|req|6.5-29ns,ver|
|2026-12-27|Tighten Core::apply 50->20ns(1-pass Query,4-bigram)|Req:<20ns(state<20ns;doc floor)|flight/src/{core,lab}.rs|req|6.5-18.5ns|
|2026-12-27|Sub-ms Flight(p50=0.6ms):3D cache,Galley,wasm-opt|Req:1ms click-to-pixel|flight/src/*,scripts/flight.ts|req|Cr 0.6ms,ver|
|2026-12-27|Rel 0.23.0|Flight parity,<20ns,sub-ms click|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-27|Flight frametime1:O(1) step,7 exp(),0.75x GL2|Req:99%(95.7% 4.6->0.2ms)|flight/src/{scene,gpu,app}.rs|req|Cr 0.20ms,ver|
|2026-12-27|Flight frametime2:0-bloom 0.5x GL2,CURVE=2,8.6ns|Req:99.9% frametime|flight/src/*,tests/budget.rs|req|8.6ns,0.1ms|
|2026-12-28|Full visual pass(Dark/Win2K/Flight)+retake shots|Req:zero pixel nitpicks|web/*,flight/*,docs/*.png|req|1665,Cr/FF/WK; not run: `cargo clippy` (clippy and rustc ver|
|2026-12-28|win2kcss->0.15.0(9099922)+adapt win2k.css|Clear,:open,LEDs,sunken,fc|web/win2k/*,win2k.css|req|verify,Cr+fc|
|2026-12-28|Rel 0.25.0|Dark/Win2K/Flight polish,win2k 0.15|pkg,SEC,TM,CL|rel|verify,tag|
|2026-12-29|Cockpit command palette(Ctrl+K/⌘K)+offers rule|Req:surprise me;multi-step|web/{palette,app,panes}.ts|mnt|check,E2E|
|2026-12-29|Rel 0.26.0|Cockpit command palette & shots|pkg,SEC,TM,CL|mnt|verify,tag|
|2026-12-30|Compressed repo markdown docs (~80% aggregate byte cut, ~87% word cut) while preserving routes, limits, commands, tests, and provenance rows|reduce doc bloat|AGENTS.md,CHANGELOG.md,CONTRIBUTING.md,DESIGN.md,PRODUCT.md,README.md,SECURITY.md,docs/*.md|maintainer|make verify; anchor/link check|
|2026-12-30|Release 0.27.0|Minor release with three 0.188.0, actions/download-artifact 8.0.2, and compressed docs|package.json,SECURITY.md,docs/THREAT_MODEL.md,CHANGELOG.md,docs/provenance.md|maintainer|make verify; release.test.ts on v0.27.0|
|2026-12-30|macOS binary cross-compiled on Linux without AOT;native Mac checks moved to non-blocking macos.yml|macOS runners queued 60-120 min;Bun AOT cannot cross-compile|scripts/{compile,macho}.ts,Makefile,.github/workflows/{ci,release,macos}.yml,tests/{macho,release}.test.ts,README,AGENTS,CONTRIBUTING,TM,CL|user|signature vs rcodesign;Linux twin smoke;check/validate|
|2027-01-02|`Renew GitHub login` button and `POST /api/sessions/:id/git-login`|Grok replaces a machine's expired GitHub login only when an agent turn starts|src/{server,sortie,route}.ts,web/{app,palette}.ts,web/index.html,scripts/demo-sortie,tests/{server,ux}.test.ts,tests/fixtures/fake-sortie,TM,CL|user|make verify;demo in a browser|
