import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Outlet, useLocation, useNavigate, useNavigation, useNavigationType } from "react-router";
import { useChatActions } from "../../features/ask/chatActions";
import { JobsButton } from "../../features/jobs/JobsButton";
import { invoke } from "../../lib/ipc";
import { isMapPath } from "../paths";
import { useSection } from "../useSection";
import { Finder, type FinderScope } from "../Finder";
import { LaunchEngineNotice } from "../LaunchEngineNotice";
import { useMenuLock } from "../menu-state";
import { profileQuery } from "../../lib/queries";
import { Button } from "../../components/Button";
import { Sidebar } from "./Sidebar";

export function Shell() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  // A page loads on its first visit, and the previous one stays until it has. The column and the highlighted door
  // follow the page being opened from the start, so they never depend on how long that takes.
  const target = useNavigation().location ?? location;
  const section = useSection(target);
  const client = useQueryClient();
  const actions = useChatActions();
  const [finder, setFinder] = useState<FinderScope | null>(null);
  // A page opened, or a Settings page switched, starts at the top: the window keeps its scroll from the page before, which
  // would leave a long chat's offset on a short page with its heading cut off. Going back is left to `history.ts`, which
  // brings what opened the page into view, and a move inside one page (a lesson's next part, a filter) changes only the
  // query. This runs before the page's own effects, so a page that scrolls itself on arrival (a chat to its last reply,
  // Settings to a section's link) still does.
  const navigationType = useNavigationType();
  // Null until the shell has shown a page: a lesson or a review has no shell, so leaving one draws it anew.
  const shownPath = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (shownPath.current === location.pathname) return;
    shownPath.current = location.pathname;
    if (navigationType !== "POP") window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  }, [location.pathname, navigationType]);
  const profile = useQuery({ ...profileQuery, retry: 10, retryDelay: 300 });

  // Setup is a closed flow: no section and no Settings until it ends. A profile-less launch is already on its way there.
  const inSetup =
    location.pathname.startsWith("/onboarding") ||
    (profile.isSuccess && !profile.data);

  const activeSimulation = useQuery({
    queryKey: ["active-simulation"],
    queryFn: () => invoke("study.activeSimulation", {}),
    enabled: profile.isSuccess && Boolean(profile.data),
    // No polling: the exam page invalidates this when an exam starts, runs out of time or is handed in.
  });
  // The menu leaves a running simulation alone, like the redirect below.
  useMenuLock(Boolean(activeSimulation.data));
  useEffect(() => {
    if (activeSimulation.data && location.pathname.startsWith("/ask"))
      navigate(
        `/plans/${activeSimulation.data.planId}/exam/${activeSimulation.data.attemptId}`,
        { replace: true },
      );
  }, [activeSimulation.data, location.pathname, navigate]);

  useEffect(() => {
    if (profile.isSuccess) return;
    return window.pyxis.onPort(() => {
      void client.invalidateQueries({ queryKey: ["profile"] });
    });
  }, [client, profile.isSuccess]);

  useEffect(() => {
    if (!profile.isSuccess || profile.data) return;
    if (location.pathname.startsWith("/onboarding")) return;
    navigate("/onboarding");
  }, [profile.isSuccess, profile.data, location.pathname, navigate]);

  // Answers outside a plan use the profile's content language, which must follow the interface. Profiles saved before
  // 0.2.3 could keep "Italian" under an English interface.
  const storedLanguage = profile.data?.contentLanguage;
  const interfaceLanguage = i18n.language === "en" ? "English" : "Italian";
  useEffect(() => {
    if (!storedLanguage || storedLanguage === interfaceLanguage) return;
    void invoke("profile.save", { contentLanguage: interfaceLanguage })
      .then(() => client.invalidateQueries({ queryKey: ["profile"] }))
      .catch(() => undefined);
  }, [storedLanguage, interfaceLanguage, client]);

  // Once setup is done, core downloads the scan-reading data in the background, as a job in Attività. It asks nothing,
  // skips data that is already here, and retries a download that stopped in an earlier session.
  const setUp = !inSetup && Boolean(profile.data);
  useEffect(() => {
    if (!setUp) return;
    void invoke("sources.ocrDataAuto", {})
      .then(() => {
        void client.invalidateQueries({ queryKey: ["ocr-data"] });
        void client.invalidateQueries({ queryKey: ["jobs"] });
      })
      // Nothing to show: a screen that needs the data starts the download again, or offers it.
      .catch(() => undefined);
  }, [setUp, client]);

  // A running exam simulation hides Chiedi, as the redirect above keeps the student out of it; so does the moment the
  // simulation check is still out.
  const simulation = activeSimulation.isLoading || Boolean(activeSimulation.data);

  // Cmd+K (Ctrl+K) searches the whole app, wherever the sidebar is.
  useEffect(() => {
    if (inSetup || simulation) return;
    const mac = window.pyxis.platform === "darwin";
    const onKey = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "k" || event.shiftKey || event.altKey) return;
      if (mac ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      setFinder("all");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [inSetup, simulation]);

  // Attività grows past its 46px when jobs run or wait. Pages keep clear of it by `--corner-room` (global.css), which
  // follows `--corner-tools`, the room the button measures now, so the chat's subject chip and every page's right edge
  // stop at its left edge.
  const corner = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const tools = corner.current;
    if (!tools) return;
    const root = document.documentElement;
    const place = () => root.style.setProperty("--corner-tools", `${Math.max(64, Math.ceil(tools.offsetWidth) + 18)}px`);
    place();
    const observer = new ResizeObserver(place);
    observer.observe(tools);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--corner-tools");
    };
  }, [inSetup]);

  // Every page sits in the one column (global.css); Chiedi runs edge to edge, and a map fills the window's height.
  const container =
    target.pathname.startsWith("/ask")
      ? "px-shell-container px-shell-bleed"
      : isMapPath(target.pathname)
        ? "px-shell-container px-shell-fill"
        : "px-shell-container";

  return (
    <div className={inSetup ? "px-app px-in-setup" : "px-app"}>
      {inSetup ? (
        // Setup is one closed flow: the jobs its material starts, and no way out of it. The page shows the mark beside
        // its steps.
        <header className="px-setup-top">
          <JobsButton />
        </header>
      ) : (
        <Sidebar
          section={section}
          simulation={simulation}
          onSearch={setFinder}
          actions={actions}
        />
      )}
      <div className="px-column">
        {/* Where notices open (App.tsx): the top of this column, so they stay beside the sidebar. */}
        <div className="px-message-host" />
        {activeSimulation.data ? (
          // An exam in progress, on every page of the shell: in the top strip, beside Attività's row and lined up with
          // the page's left edge (the strip takes the page's own width rules), so it takes no height from the page.
          <div className="px-resume-strip">
            <div className={`${container} px-resume-row`}>
              <Button
                variant="secondary"
                size="sm"
                onClick={() =>
                  navigate(`/plans/${activeSimulation.data!.planId}/exam/${activeSimulation.data!.attemptId}`)
                }
              >
                {t("simulation.resume")}
              </Button>
            </div>
          </div>
        ) : null}
        <div className="px-drag" aria-hidden />
        {inSetup ? null : (
          // Attività, in the top-right corner of every page, with its list opening under it.
          <div className="px-corner-tools" ref={corner}>
            <JobsButton keep />
          </div>
        )}
      <LaunchEngineNotice ready={profile.isSuccess && Boolean(profile.data)} />
      <main className={container}>
        <div className="shell-page">
          <Outlet />
        </div>
      </main>
      </div>
      <Finder scope={finder} onClose={() => setFinder(null)} actions={actions} />
    </div>
  );
}
