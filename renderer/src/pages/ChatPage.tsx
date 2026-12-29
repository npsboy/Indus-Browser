import React, { useState, useEffect, useRef, useMemo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import "highlight.js/styles/github-dark.css";
import "./ChatPage.css";
import deleteIcon from "../assets/Icons/Delete-Red.png";
import editIcon from "../assets/Icons/Edit-Grey.png";
import moreIcon from "../assets/Icons/More-Grey.png";
import logo from "../assets/logos/Logo-Orange.png";
import { useLoadingText } from "../hooks/useLoadingText";
import { useImageAttachment } from "../hooks/useImageAttachment";
import { ApprovalCard, TakeoverCard } from "../components/ApprovalCard";
import { AgentFeedGroup, AgentFeedLine } from "../components/AgentSidebar/Conversation";
import { IS_INCOGNITO } from "../lib/windowConfig";
import {
  ASSISTANT_MODE_LABELS, answerApproval, answerChatApproval, deleteAllSidebarSessions, finishTakeover, setAgentRunState, showAgentTab, useSessionsStore,
} from "../stores/sessionsStore";

const WELCOME_QUOTES = [
  '"The important thing is not to stop questioning." — Albert Einstein',
  "\"I don't know what I think until I write it down.\" — Joan Didion",
  '"The beginning is always today." — Mary Shelley',
  '"The unexamined life is not worth living." — Socrates (as recorded by Plato)',
  '"A problem well stated is a problem half solved." — Charles Kettering',
];

function pickWelcomeQuote() {
  return WELCOME_QUOTES[Math.floor(Math.random() * WELCOME_QUOTES.length)];
}

const MARKDOWN_REMARK_PLUGINS = [remarkGfm];
const MARKDOWN_REHYPE_PLUGINS = [rehypeHighlight];

function MarkdownCodeBlock({ children, ...props }: React.ComponentPropsWithoutRef<"pre">) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);

  const handleCopyCode = () => {
    const text = wrapperRef.current?.querySelector("code")?.textContent || "";
    if (!text) return;
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="chat-code-block" ref={wrapperRef}>
      <button type="button" className="chat-code-copy-btn" aria-label="Copy code" onClick={handleCopyCode}>
        <span className="material-symbols-outlined">{copied ? "check" : "content_copy"}</span>
      </button>
      <pre {...props}>{children}</pre>
    </div>
  );
}

const MARKDOWN_COMPONENTS = { pre: MarkdownCodeBlock };

/** A conversation in the list: the same sessions the sidebar shows (main owns them). */
type ChatSession = {
  id: string;
  title: string;
  updatedAt: number;
  mode: SessionMode;
  projectId?: string;
};

type Project = {
  id: string;
  name: string;
  createdAt: number;
};

type ChatPageProps = {
  tabId: string;
  initialUrl: string;
  onUrlChange?: (newUrl: string) => void;
  onTitleChange?: (title: string) => void;
  onExitToNewTab?: () => void;
};

const PROJECTS_STORAGE_KEY = "indus-browser.projects.v1";
// Projects are a page-only grouping: which project each conversation belongs to.
const PROJECT_MAP_KEY = "indus-browser.session-projects.v1";
const PROJECT_PREVIEW_LIMIT = 5;
const NO_APPROVALS: AgentApprovalRequest[] = [];

function loadProjects(): Project[] {
  try {
    const data = localStorage.getItem(PROJECTS_STORAGE_KEY);
    return data ? JSON.parse(data) : [];
  } catch {
    return [];
  }
}

function saveProjects(projects: Project[]) {
  localStorage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(projects));
}

function loadProjectMap(): Record<string, string> {
  try {
    const data = localStorage.getItem(PROJECT_MAP_KEY);
    return data ? JSON.parse(data) : {};
  } catch {
    return {};
  }
}

function saveProjectMap(map: Record<string, string>) {
  localStorage.setItem(PROJECT_MAP_KEY, JSON.stringify(map));
}

/** Wipes the page-only project assignments (used when every conversation is deleted). */
export function clearProjectAssignments() {
  localStorage.removeItem(PROJECT_MAP_KEY);
}

function formatChatDate(timestamp: number): string {
  const date = new Date(timestamp);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

const MODE_ICONS: Record<SessionMode, string> = { auto: "auto_awesome", agent: "smart_toy", chat: "chat_bubble" };

export default function ChatPage({ tabId: _tabId, initialUrl, onUrlChange, onTitleChange, onExitToNewTab }: ChatPageProps) {
  const urlObj = new URL(initialUrl);
  const initialQuery = urlObj.searchParams.get("q") || "";
  const existingChatId = urlObj.searchParams.get("id");
  const initialProjectId = urlObj.searchParams.get("project");

  const summaries = useSessionsStore((s) => s.summaries);
  const runningAgents = useSessionsStore((s) => s.runningAgents);
  const pendingApprovals = useSessionsStore((s) => s.pendingApprovals);
  const chatApproval = useSessionsStore((s) => s.chatApproval);
  const chatStreams = useSessionsStore((s) => s.chatStreams);

  const [projects, setProjects] = useState<Project[]>(loadProjects);
  const [projectMap, setProjectMap] = useState<Record<string, string>>(loadProjectMap);
  const [currentChatId, setCurrentChatId] = useState<string | null>(existingChatId);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(existingChatId ? null : initialProjectId);
  const [messages, setMessages] = useState<SessionMessage[]>([]);
  const [mode, setMode] = useState<SessionMode>("auto");
  const [showModeMenu, setShowModeMenu] = useState(false);
  const [input, setInput] = useState("");
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [isChatSearchOpen, setIsChatSearchOpen] = useState(false);
  const [chatSearchQuery, setChatSearchQuery] = useState("");
  const [openMenuChatId, setOpenMenuChatId] = useState<string | null>(null);
  const [movingChatId, setMovingChatId] = useState<string | null>(null);
  const [isTitleMenuOpen, setIsTitleMenuOpen] = useState(false);
  const [editingChatId, setEditingChatId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const [isCreatingProject, setIsCreatingProject] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [openProjectMenuId, setOpenProjectMenuId] = useState<string | null>(null);
  const [editingProjectId, setEditingProjectId] = useState<string | null>(null);
  const [editingProjectName, setEditingProjectName] = useState("");
  const [expandedProjectIds, setExpandedProjectIds] = useState<Record<string, boolean>>({});
  const [collapsedProjectIds, setCollapsedProjectIds] = useState<Record<string, boolean>>({});
  const [draggedChatId, setDraggedChatId] = useState<string | null>(null);
  const [dragOverTarget, setDragOverTarget] = useState<string | null>(null);
  const [welcomeQuote, setWelcomeQuote] = useState(pickWelcomeQuote);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [foldedGroups, setFoldedGroups] = useState<Set<number>>(() => new Set());
  const imageAttachment = useImageAttachment();
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const chatSearchInputRef = useRef<HTMLInputElement>(null);
  const chatMenuRef = useRef<HTMLDivElement>(null);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const titleMenuRef = useRef<HTMLDivElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const newProjectInputRef = useRef<HTMLInputElement>(null);
  const renameProjectInputRef = useRef<HTMLInputElement>(null);
  const isCancellingRename = useRef(false);
  const isCancellingProjectRename = useRef(false);
  const initialized = useRef(false);
  const seenCurrent = useRef(false);
  // The conversation whose view is being fetched: its message events are already in the answer.
  const loadingId = useRef<string | null>(null);
  const currentIdRef = useRef<string | null>(currentChatId);
  currentIdRef.current = currentChatId;

  const currentSummary = currentChatId ? summaries[currentChatId] : undefined;
  const isAgentRunning = !!(currentChatId && runningAgents[currentChatId]);
  const isAgentPaused = !!(currentChatId && runningAgents[currentChatId]?.paused);
  const isChatBusy = !!currentSummary?.chatBusy;
  const streamingReply = currentChatId ? chatStreams[currentChatId] ?? null : null;
  const approvals = (currentChatId && pendingApprovals[currentChatId]) || NO_APPROVALS;
  const isLoading = isChatBusy && streamingReply === null && !(chatApproval && chatApproval.sessionId === currentChatId);
  const loadingText = useLoadingText(isLoading);

  // ---- Conversations (main owns them) ---------------------------------------------------

  const chats: ChatSession[] = useMemo(() => Object.values(summaries)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((x) => ({ id: x.id, title: x.title, updatedAt: x.updatedAt, mode: x.mode, projectId: projectMap[x.id] })), [summaries, projectMap]);

  /** Shows conversation `id`: its messages come from main. */
  const loadChat = (id: string) => {
    loadingId.current = id;
    setMessages([]);
    window.api?.sessions.get(id).then((view) => {
      if (currentIdRef.current !== id) return;
      loadingId.current = null;
      if (!view) return;
      setMessages(view.messages);
      setMode(view.mode);
    }).catch(() => { if (loadingId.current === id) loadingId.current = null; });
  };

  // Live updates for the open conversation.
  useEffect(() => {
    const api = window.api?.sessions;
    if (!api) return;
    const off = api.onMessages((id, from, incoming) => {
      if (id !== currentIdRef.current || loadingId.current === id) return;
      setMessages((prev) => {
        if (from <= prev.length) return [...prev.slice(0, from), ...incoming];
        queueMicrotask(() => loadChat(id)); // missed an update: fetch the whole view again
        return prev;
      });
    });
    return () => off();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A conversation deleted elsewhere (the sidebar, Settings) leaves this page.
  useEffect(() => {
    if (!currentChatId) return;
    if (summaries[currentChatId]) { seenCurrent.current = true; return; }
    if (seenCurrent.current) startNewChat();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summaries, currentChatId]);

  // Keep the tab URL in sync with the current chat / project context
  useEffect(() => {
    if (onUrlChange) {
      if (currentChatId) {
        onUrlChange(`indus://chat?id=${currentChatId}`);
      } else if (activeProjectId) {
        onUrlChange(`indus://chat?project=${activeProjectId}`);
      } else {
        onUrlChange(`indus://chat`);
      }
    }
  }, [currentChatId, activeProjectId, onUrlChange]);

  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;
    if (existingChatId) loadChat(existingChatId);
    else if (initialQuery) void handleSend(initialQuery);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existingChatId, initialQuery]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, streamingReply, approvals.length, chatApproval]);

  useEffect(() => {
    if (editingChatId) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [editingChatId]);

  useEffect(() => {
    if (editingProjectId) {
      renameProjectInputRef.current?.focus();
      renameProjectInputRef.current?.select();
    }
  }, [editingProjectId]);

  useEffect(() => {
    if (isCreatingProject) {
      newProjectInputRef.current?.focus();
    }
  }, [isCreatingProject]);

  useEffect(() => {
    if (isChatSearchOpen) {
      chatSearchInputRef.current?.focus();
    }
  }, [isChatSearchOpen]);

  useEffect(() => {
    const closeMenu = (event: MouseEvent) => {
      if (!chatMenuRef.current?.contains(event.target as Node)) {
        setOpenMenuChatId(null);
        setMovingChatId(null);
      }
      if (!projectMenuRef.current?.contains(event.target as Node)) {
        setOpenProjectMenuId(null);
      }
      if (!titleMenuRef.current?.contains(event.target as Node)) {
        setIsTitleMenuOpen(false);
      }
      if (!(event.target as HTMLElement).closest?.(".chat-mode-picker")) setShowModeMenu(false);
    };

    document.addEventListener("mousedown", closeMenu);
    return () => document.removeEventListener("mousedown", closeMenu);
  }, []);

  // Auto-resize textarea as input changes
  useEffect(() => {
    const textarea = textareaRef.current;
    if (textarea) {
      const MAX_HEIGHT = 200;
      textarea.style.height = "auto";
      const newHeight = Math.min(textarea.scrollHeight, MAX_HEIGHT);
      textarea.style.height = `${newHeight}px`;
      textarea.style.overflowY = textarea.scrollHeight > MAX_HEIGHT ? "auto" : "hidden";
    }
  }, [input]);

  // Mount-only entrance animation (not replayed when switching back to this tab).
  const [isEntering, setIsEntering] = useState(true);

  /** Sends a message; main gives it to chat or to the agent by the mode (the same path as the sidebar). */
  const handleSend = async (text: string) => {
    const body = text.trim();
    if (!body) return;
    // In Auto, a message sent while this conversation's agent is running is a follow-up for it.
    const toAgent = mode === "agent" || (mode === "auto" && isAgentRunning);
    if (!toAgent && isChatBusy) return;

    let id = currentChatId;
    if (!id) {
      id = crypto.randomUUID();
      // A conversation started inside a project belongs to it.
      if (activeProjectId) assignProject(id, activeProjectId);
      currentIdRef.current = id;
      seenCurrent.current = false;
      setCurrentChatId(id);
      setActiveProjectId(null);
    }
    setInput("");
    const attachedImage = toAgent ? null : imageAttachment.pendingImage;
    if (!toAgent) imageAttachment.clear();
    if (toAgent && !IS_INCOGNITO) setAgentRunState(id, { paused: false });
    const result = await window.api?.sessions.send({
      sessionId: id,
      text: body,
      mode,
      ...(attachedImage ? { imageUrl: attachedImage.dataUrl } : {}),
    });
    if (result?.error) {
      if (toAgent) setAgentRunState(id, null);
      setInput((current) => current || body);
    }
  };

  const handleCopy = async (content: string, index: number) => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedIndex(index);
      window.setTimeout(() => {
        setCopiedIndex((current) => (current === index ? null : current));
      }, 1500);
    } catch (e) {
      console.error("Copy failed", e);
      setCopyError("Couldn't copy to clipboard.");
      window.setTimeout(() => setCopyError(null), 2500);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend(input);
    }
  };

  const stopRun = () => {
    if (!currentChatId) return;
    window.api?.stopAgent(currentChatId);
    setAgentRunState(currentChatId, null);
  };
  const togglePause = () => {
    if (!currentChatId) return;
    if (isAgentPaused) window.api?.resumeAgent(currentChatId);
    else window.api?.pauseAgent(currentChatId);
    setAgentRunState(currentChatId, { paused: !isAgentPaused });
  };
  const resumeRun = () => {
    if (!currentChatId) return;
    setAgentRunState(currentChatId, { paused: false });
    window.api?.resumeAgent(currentChatId);
  };

  const startNewChat = () => {
    currentIdRef.current = null;
    loadingId.current = null;
    seenCurrent.current = false;
    setCurrentChatId(null);
    setActiveProjectId(null);
    setMessages([]);
    setOpenMenuChatId(null);
    setMovingChatId(null);
    setIsTitleMenuOpen(false);
    setEditingChatId(null);
    setWelcomeQuote(pickWelcomeQuote());
  };

  const openChat = (chat: ChatSession) => {
    currentIdRef.current = chat.id;
    seenCurrent.current = true;
    setCurrentChatId(chat.id);
    setActiveProjectId(null);
    setMode(chat.mode);
    loadChat(chat.id);
    setOpenMenuChatId(null);
    setMovingChatId(null);
  };

  const openProject = (projectId: string) => {
    currentIdRef.current = null;
    setCurrentChatId(null);
    setActiveProjectId(projectId);
    setMessages([]);
    setInput("");
    setOpenProjectMenuId(null);
    setOpenMenuChatId(null);
  };

  const renameChat = (chat: ChatSession) => {
    setEditingChatId(chat.id);
    setEditingTitle(chat.title);
    setOpenMenuChatId(null);
  };

  const commitRename = () => {
    if (!editingChatId) return;
    if (isCancellingRename.current) {
      isCancellingRename.current = false;
      return;
    }
    const nextTitle = editingTitle.trim();
    if (nextTitle) window.api?.sessions.rename(editingChatId, nextTitle);
    setEditingChatId(null);
    setEditingTitle("");
  };

  const cancelRename = () => {
    isCancellingRename.current = true;
    setEditingChatId(null);
    setEditingTitle("");
  };

  const handleRenameKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      commitRename();
    }

    if (event.key === "Escape") {
      event.preventDefault();
      cancelRename();
    }
  };

  const deleteChat = (chatId: string) => {
    window.api?.sessions.remove(chatId);
    setAgentRunState(chatId, null);
    if (chatId === currentChatId) startNewChat();
    setOpenMenuChatId(null);
    setMovingChatId(null);
    setIsTitleMenuOpen(false);
  };

  const deleteEverything = () => {
    if (!window.confirm("Delete all conversations, here and in the sidebar? This can't be undone.")) return;
    deleteAllSidebarSessions();
    startNewChat();
  };

  const assignProject = (chatId: string, projectId: string | null) => {
    setProjectMap((prev) => {
      const next = { ...prev };
      if (projectId) next[chatId] = projectId;
      else delete next[chatId];
      saveProjectMap(next);
      return next;
    });
  };

  const moveChatToProject = (chatId: string, projectId: string | null) => {
    assignProject(chatId, projectId);
    setMovingChatId(null);
    setOpenMenuChatId(null);
  };

  const handleChatDragStart = (event: React.DragEvent, chatId: string) => {
    event.dataTransfer.setData("text/plain", chatId);
    event.dataTransfer.effectAllowed = "move";
    setDraggedChatId(chatId);
  };

  const handleChatDragEnd = () => {
    setDraggedChatId(null);
    setDragOverTarget(null);
  };

  const handleDropTargetDragOver = (event: React.DragEvent, target: string) => {
    if (!draggedChatId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setDragOverTarget(target);
  };

  const handleDropTargetDragLeave = (target: string) => {
    setDragOverTarget((current) => (current === target ? null : current));
  };

  const handleProjectDrop = (event: React.DragEvent, projectId: string) => {
    event.preventDefault();
    const chatId = event.dataTransfer.getData("text/plain");
    if (chatId) moveChatToProject(chatId, projectId);
    setDraggedChatId(null);
    setDragOverTarget(null);
  };

  const handleRecentsDrop = (event: React.DragEvent) => {
    event.preventDefault();
    const chatId = event.dataTransfer.getData("text/plain");
    if (chatId) moveChatToProject(chatId, null);
    setDraggedChatId(null);
    setDragOverTarget(null);
  };

  const createProject = () => {
    const name = newProjectName.trim();
    if (!name) {
      setIsCreatingProject(false);
      setNewProjectName("");
      return;
    }

    const project: Project = { id: crypto.randomUUID(), name, createdAt: Date.now() };
    setProjects(prev => {
      const updated = [project, ...prev];
      saveProjects(updated);
      return updated;
    });
    setNewProjectName("");
    setIsCreatingProject(false);
  };

  const handleNewProjectKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      createProject();
    }
    if (event.key === "Escape") {
      event.preventDefault();
      setIsCreatingProject(false);
      setNewProjectName("");
    }
  };

  const renameProject = (project: Project) => {
    setEditingProjectId(project.id);
    setEditingProjectName(project.name);
    setOpenProjectMenuId(null);
  };

  const commitProjectRename = () => {
    if (!editingProjectId) return;
    if (isCancellingProjectRename.current) {
      isCancellingProjectRename.current = false;
      return;
    }

    const nextName = editingProjectName.trim();
    if (!nextName) {
      setEditingProjectId(null);
      setEditingProjectName("");
      return;
    }

    setProjects(prev => {
      const updated = prev.map(p => p.id === editingProjectId ? { ...p, name: nextName } : p);
      saveProjects(updated);
      return updated;
    });
    setEditingProjectId(null);
    setEditingProjectName("");
  };

  const cancelProjectRename = () => {
    isCancellingProjectRename.current = true;
    setEditingProjectId(null);
    setEditingProjectName("");
  };

  const handleProjectRenameKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      commitProjectRename();
    }
    if (event.key === "Escape") {
      event.preventDefault();
      cancelProjectRename();
    }
  };

  const deleteProject = (projectId: string) => {
    setProjects(prev => {
      const updated = prev.filter(p => p.id !== projectId);
      saveProjects(updated);
      return updated;
    });

    setProjectMap(prev => {
      const next = Object.fromEntries(Object.entries(prev).filter(([, project]) => project !== projectId));
      saveProjectMap(next);
      return next;
    });

    if (activeProjectId === projectId) {
      setActiveProjectId(null);
    }
    setOpenProjectMenuId(null);
  };

  const toggleProjectExpanded = (projectId: string) => {
    setExpandedProjectIds(prev => ({ ...prev, [projectId]: !prev[projectId] }));
  };

  const toggleProjectCollapsed = (projectId: string) => {
    setCollapsedProjectIds(prev => ({ ...prev, [projectId]: !prev[projectId] }));
  };

  const currentChatTitle = chats.find(c => c.id === currentChatId)?.title || "New chat";
  const activeProject = activeProjectId ? projects.find(p => p.id === activeProjectId) || null : null;
  const isProjectView = !currentChatId && !!activeProject;
  const isEmptyChat = !isProjectView && !currentChatId;

  const trimmedSearch = chatSearchQuery.trim().toLowerCase();
  const isSearching = trimmedSearch.length > 0;
  const searchResults = isSearching
    ? chats.filter(c => c.title.toLowerCase().includes(trimmedSearch))
    : [];
  const unassignedChats = chats.filter(c => !c.projectId);
  const projectChatsMap = new Map<string, ChatSession[]>();
  projects.forEach(p => {
    projectChatsMap.set(p.id, chats.filter(c => c.projectId === p.id));
  });
  const activeProjectChats = activeProjectId ? (projectChatsMap.get(activeProjectId) || []) : [];

  // Keep the browser tab's title in sync with the current chat / project
  useEffect(() => {
    onTitleChange?.(isProjectView && activeProject ? activeProject.name : currentChatTitle);
  }, [currentChatTitle, isProjectView, activeProject, onTitleChange]);

  const renderChatListItem = (chat: ChatSession) => (
    <div
      key={chat.id}
      className={`chat-list-item ${chat.id === currentChatId ? 'active' : ''} ${draggedChatId === chat.id ? 'dragging' : ''}`}
      draggable={editingChatId !== chat.id}
      onDragStart={(event) => handleChatDragStart(event, chat.id)}
      onDragEnd={handleChatDragEnd}
      onClick={() => openChat(chat)}
    >
      {editingChatId === chat.id ? (
        <input
          ref={renameInputRef}
          className="chat-list-rename-input"
          value={editingTitle}
          onChange={(event) => setEditingTitle(event.target.value)}
          onBlur={commitRename}
          onKeyDown={handleRenameKeyDown}
          onClick={(event) => event.stopPropagation()}
        />
      ) : (
        <span className="chat-list-item-title">{chat.title}</span>
      )}
      <button
        className="chat-list-more-btn"
        type="button"
        aria-label={`Open options for ${chat.title}`}
        onClick={(event) => {
          event.stopPropagation();
          setMovingChatId(null);
          setOpenMenuChatId(openMenuChatId === chat.id ? null : chat.id);
        }}
      >
        <img src={moreIcon} alt="" className="icon-adaptive" />
      </button>
      {openMenuChatId === chat.id && (
        <div className="chat-item-menu" ref={chatMenuRef} onClick={(event) => event.stopPropagation()}>
          {movingChatId === chat.id ? (
            <>
              <button type="button" className="chat-item-menu-option" onClick={() => moveChatToProject(chat.id, null)}>
                <span>No project</span>
              </button>
              {projects.map(p => (
                <button key={p.id} type="button" className="chat-item-menu-option" onClick={() => moveChatToProject(chat.id, p.id)}>
                  <span className="material-symbols-outlined">folder</span>
                  <span>{p.name}</span>
                </button>
              ))}
              {projects.length === 0 && (
                <div className="chat-item-menu-hint">No projects yet</div>
              )}
            </>
          ) : (
            <>
              <button type="button" className="chat-item-menu-option" onClick={() => renameChat(chat)}>
                <img src={editIcon} alt="" className="icon-adaptive" />
                <span>Rename</span>
              </button>
              <button type="button" className="chat-item-menu-option" onClick={() => setMovingChatId(chat.id)}>
                <span className="material-symbols-outlined">drive_file_move</span>
                <span>Move to project</span>
              </button>
              <button type="button" className="chat-item-menu-option delete" onClick={() => deleteChat(chat.id)}>
                <img src={deleteIcon} alt="" />
                <span>Delete</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );

  /** The conversation's messages: your messages, replies, and the agent's steps folded into "N steps" groups. */
  const renderMessages = () => {
    const inFeed = (m: SessionMessage | undefined) => m?.role === "narration" || m?.role === "agent";
    return messages.map((msg, i) => {
      if (inFeed(msg)) {
        if (inFeed(messages[i - 1])) return null;
        let end = i;
        while (inFeed(messages[end + 1])) end++;
        const run = messages.slice(i, end + 1);
        return (
          <div key={i} className="chat-msg-row conversant">
            <AgentFeedGroup
              actions={run.filter((m) => m.role === "agent").length}
              collapsed={foldedGroups.has(i)}
              onToggle={() => setFoldedGroups((prev) => { const next = new Set(prev); if (!next.delete(i)) next.add(i); return next; })}
            >
              {run.map((m, j) => m.role === "narration"
                ? <div key={j} className="agent-narration">{m.text}</div>
                : <AgentFeedLine key={j} text={m.text} />)}
            </AgentFeedGroup>
          </div>
        );
      }
      if (msg.role === "user") {
        return (
          <div key={i} className="chat-msg-row user">
            <div className="chat-bubble-inner user"><ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS}>{msg.text}</ReactMarkdown></div>
          </div>
        );
      }
      if (msg.role === "reply") {
        return (
          <div key={i} className="chat-msg-row conversant">
            <div className="chat-bubble-inner conversant">
              <ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS} rehypePlugins={MARKDOWN_REHYPE_PLUGINS} components={MARKDOWN_COMPONENTS}>
                {msg.text}
              </ReactMarkdown>
            </div>
            <div className="chat-msg-actions">
              <button type="button" className="chat-icon-btn small" aria-label="Copy message" onClick={() => handleCopy(msg.text, i)}>
                <span className="material-symbols-outlined">{copiedIndex === i ? "check" : "content_copy"}</span>
              </button>
            </div>
          </div>
        );
      }
      if (msg.role === "mode") {
        const toAgent = msg.text === "agent";
        return (
          <div key={i} className="chat-mode-switch" role="separator">
            <span className="material-symbols-outlined">{toAgent ? "smart_toy" : "chat_bubble"}</span>
            Switched to {toAgent ? "Agent" : "Chat"}
          </div>
        );
      }
      if (msg.role === "view") return null;
      if ((msg.role as string) === "supervisor") return null;
      return (
        <div key={i} className="chat-msg-row system">
          <div className="chat-bubble-inner system">{msg.text}</div>
        </div>
      );
    });
  };

  const chatInputBox = (
    <div className="chat-input-stack">
      {isAgentRunning ? (
        <div className="chat-run-row">
          <span className="chat-run-label"><span className="assistant-session-running" />{isAgentPaused ? "Agent paused" : "Agent working"}</span>
          {approvals.length === 0 && <button type="button" className="chat-run-btn" onClick={togglePause}>{isAgentPaused ? "Resume" : "Pause"}</button>}
          <button type="button" className="chat-run-btn" onClick={stopRun}>Stop</button>
        </div>
      ) : currentSummary?.resumable ? (
        <div className="chat-run-row">
          <span className="chat-run-label">The agent stopped before finishing.</span>
          <button type="button" className="chat-run-btn" onClick={resumeRun}>Resume</button>
        </div>
      ) : null}
      {imageAttachment.pendingImage && (
        <div className="pending-attachment-chip">
          <img
            src={imageAttachment.pendingImage.dataUrl}
            alt={imageAttachment.pendingImage.name}
            className="pending-attachment-thumb"
          />
          <span className="pending-attachment-name">{imageAttachment.pendingImage.name}</span>
          <button
            type="button"
            className="pending-attachment-remove"
            onClick={imageAttachment.clear}
            aria-label="Remove attachment"
          >
            ×
          </button>
        </div>
      )}
      {imageAttachment.error && <div className="pending-attachment-error">{imageAttachment.error}</div>}
      <div className="chat-input-wrapper">
        <input {...imageAttachment.fileInputProps} />
        <button
          type="button"
          className="chat-attach-btn"
          aria-label="Attach image"
          title="Attach image"
          onClick={imageAttachment.pick}
        >
          <span className="material-symbols-outlined">attach_file</span>
        </button>
        <textarea
          ref={textareaRef}
          placeholder="Write a message..."
          value={input}
          onChange={e => setInput(e.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={imageAttachment.handlePaste}
          onDrop={imageAttachment.handleDrop}
          style={{
            minHeight: '44px',
            padding: '12px 16px',
            fontSize: '15px',
            resize: 'none',
            overflowY: 'hidden'
          }}
          rows={1}
        />
        {!IS_INCOGNITO && (
          <div className="chat-mode-picker">
            <button type="button" className="chat-mode-btn" aria-label="Mode" title="Who answers: Auto picks chat or the browser agent for you" onClick={() => setShowModeMenu((open) => !open)}>
              <span className="material-symbols-outlined">{MODE_ICONS[mode]}</span>
              {ASSISTANT_MODE_LABELS[mode]}
            </button>
            {showModeMenu && (
              <div className="chat-mode-menu">
                {(["auto", "chat", "agent"] as SessionMode[]).map((m) => (
                  <button key={m} type="button" className={m === mode ? "active" : ""} onClick={() => { setMode(m); setShowModeMenu(false); }}>
                    <span className="material-symbols-outlined">{MODE_ICONS[m]}</span>
                    {ASSISTANT_MODE_LABELS[m]}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <button className="chat-send-btn" onClick={() => handleSend(input)} aria-label="Send message">
          <span className="material-symbols-outlined">arrow_upward</span>
        </button>
      </div>
    </div>
  );

  return (
    <div
      className={`chat-page-container${isEntering ? " entering" : ""}`}
      onAnimationEnd={(event) => { if (event.target === event.currentTarget) setIsEntering(false); }}
    >
      {copyError && <div className="chat-toast chat-toast-error">{copyError}</div>}
      {isSidebarOpen && (
        <div className="chat-sidebar">
          <div className="chat-sidebar-top">
            <div className="chat-sidebar-brand">
              <img src={logo} alt="" className="chat-sidebar-brand-logo" />
              <span>Indus</span>
            </div>
            <div className="chat-sidebar-top-actions">
              {onExitToNewTab && (
                <button
                  type="button"
                  className="chat-icon-btn"
                  aria-label="Back to browsing"
                  title="Back to browsing"
                  onClick={onExitToNewTab}
                >
                  <span className="material-symbols-outlined">public</span>
                </button>
              )}
              <button
                type="button"
                className="chat-icon-btn"
                aria-label="Search chats"
                onClick={() => setIsChatSearchOpen((open) => !open)}
              >
                <span className="material-symbols-outlined">search</span>
              </button>
              <button
                type="button"
                className="chat-icon-btn"
                aria-label="Close sidebar"
                onClick={() => setIsSidebarOpen(false)}
              >
                <span className="material-symbols-outlined">left_panel_close</span>
              </button>
            </div>
          </div>

          <div className="chat-sidebar-body">
            <button className="new-chat-btn" onClick={startNewChat}>
              <span className="material-symbols-outlined">edit_square</span>
              New chat
            </button>

            {isChatSearchOpen && (
              <input
                ref={chatSearchInputRef}
                className="chat-sidebar-search-input"
                placeholder="Search chats..."
                value={chatSearchQuery}
                onChange={(event) => setChatSearchQuery(event.target.value)}
              />
            )}

            {!isSearching && (
              <div className="projects-header-row">
                <span className="recents-header">Projects</span>
                <button
                  type="button"
                  className="chat-icon-btn small"
                  aria-label="New project"
                  onClick={() => setIsCreatingProject(true)}
                >
                  <span className="material-symbols-outlined">add</span>
                </button>
              </div>
            )}

            {!isSearching && isCreatingProject && (
              <input
                ref={newProjectInputRef}
                className="chat-sidebar-search-input project-create-input"
                placeholder="Project name..."
                value={newProjectName}
                onChange={(event) => setNewProjectName(event.target.value)}
                onBlur={createProject}
                onKeyDown={handleNewProjectKeyDown}
              />
            )}

            {isSearching ? (
              <div className="chat-sidebar-scroll">
                <div className="recents-header">Search results</div>
                <div className="chat-list">
                  {searchResults.map(renderChatListItem)}
                  {searchResults.length === 0 && (
                    <div className="chat-list-empty">No chats found</div>
                  )}
                </div>
              </div>
            ) : (
              <div className="chat-sidebar-scroll">
                <div className="chat-sidebar-section">
                  {projects.map(project => {
                    const projectChats = projectChatsMap.get(project.id) || [];
                    const isExpanded = !!expandedProjectIds[project.id];
                    const isCollapsed = !!collapsedProjectIds[project.id];
                    const visibleChats = isExpanded ? projectChats : projectChats.slice(0, PROJECT_PREVIEW_LIMIT);
                    const hasMore = projectChats.length > PROJECT_PREVIEW_LIMIT;

                    return (
                      <div
                        key={project.id}
                        className={`project-group ${dragOverTarget === project.id ? 'drag-over' : ''}`}
                        onDragOver={(event) => handleDropTargetDragOver(event, project.id)}
                        onDragLeave={() => handleDropTargetDragLeave(project.id)}
                        onDrop={(event) => handleProjectDrop(event, project.id)}
                      >
                        <div
                          className={`project-row ${activeProjectId === project.id && !currentChatId ? 'active' : ''}`}
                          onClick={() => openProject(project.id)}
                        >
                          <button
                            type="button"
                            className="project-collapse-btn"
                            aria-label={isCollapsed ? `Expand ${project.name}` : `Collapse ${project.name}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              toggleProjectCollapsed(project.id);
                            }}
                          >
                            <span className="material-symbols-outlined">
                              {isCollapsed ? "chevron_right" : "expand_more"}
                            </span>
                          </button>
                          <span className="material-symbols-outlined project-row-icon">folder</span>
                          {editingProjectId === project.id ? (
                            <input
                              ref={renameProjectInputRef}
                              className="chat-list-rename-input"
                              value={editingProjectName}
                              onChange={(event) => setEditingProjectName(event.target.value)}
                              onBlur={commitProjectRename}
                              onKeyDown={handleProjectRenameKeyDown}
                              onClick={(event) => event.stopPropagation()}
                            />
                          ) : (
                            <span className="chat-list-item-title">{project.name}</span>
                          )}
                          <button
                            className="chat-list-more-btn"
                            type="button"
                            aria-label={`Open options for ${project.name}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              setOpenProjectMenuId(openProjectMenuId === project.id ? null : project.id);
                            }}
                          >
                            <img src={moreIcon} alt="" className="icon-adaptive" />
                          </button>
                          {openProjectMenuId === project.id && (
                            <div className="chat-item-menu" ref={projectMenuRef} onClick={(event) => event.stopPropagation()}>
                              <button type="button" className="chat-item-menu-option" onClick={() => renameProject(project)}>
                                <img src={editIcon} alt="" className="icon-adaptive" />
                                <span>Rename</span>
                              </button>
                              <button type="button" className="chat-item-menu-option delete" onClick={() => deleteProject(project.id)}>
                                <img src={deleteIcon} alt="" />
                                <span>Delete</span>
                              </button>
                            </div>
                          )}
                        </div>

                        {!isCollapsed && visibleChats.length > 0 && (
                          <div className="project-chat-list">
                            {visibleChats.map(chat => (
                              <div
                                key={chat.id}
                                className={`project-chat-item ${chat.id === currentChatId ? 'active' : ''} ${draggedChatId === chat.id ? 'dragging' : ''}`}
                                draggable
                                onDragStart={(event) => handleChatDragStart(event, chat.id)}
                                onDragEnd={handleChatDragEnd}
                                onClick={() => openChat(chat)}
                              >
                                {chat.title}
                              </div>
                            ))}
                            {hasMore && (
                              <button
                                type="button"
                                className="project-show-more-btn"
                                onClick={() => toggleProjectExpanded(project.id)}
                              >
                                {isExpanded ? "Show less" : `Show more (${projectChats.length - PROJECT_PREVIEW_LIMIT})`}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                <div
                  className={`chat-sidebar-section ${dragOverTarget === 'recents' ? 'drag-over' : ''}`}
                  onDragOver={(event) => handleDropTargetDragOver(event, 'recents')}
                  onDragLeave={() => handleDropTargetDragLeave('recents')}
                  onDrop={handleRecentsDrop}
                >
                  <div className="recents-header">Recents</div>
                  <div className="chat-list">
                    {unassignedChats.map(renderChatListItem)}
                    {unassignedChats.length === 0 && (
                      <div className="chat-list-empty">No chats yet</div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
          <div className="chat-sidebar-footer">
            <button type="button" className="chat-delete-all-btn" onClick={deleteEverything} disabled={chats.length === 0}>
              <span className="material-symbols-outlined">delete_sweep</span>
              Delete all chats
            </button>
          </div>
        </div>
      )}

      <div className="chat-main">
        <div className="chat-header">
          {!isSidebarOpen && (
            <button
              type="button"
              className="chat-icon-btn"
              aria-label="Open sidebar"
              onClick={() => setIsSidebarOpen(true)}
            >
              <span className="material-symbols-outlined">left_panel_open</span>
            </button>
          )}

          {isProjectView && activeProject ? (
            <div className="chat-title-dropdown" onClick={() => setIsTitleMenuOpen((open) => !open)}>
              <span className="material-symbols-outlined chat-project-header-icon">folder</span>
              <span className="chat-title-text">{activeProject.name}</span>
              <span className="dropdown-icon" aria-hidden="true">
                <svg width="10" height="6" viewBox="0 0 10 6" fill="none">
                  <path d="M1 1L5 5L9 1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </span>
              {isTitleMenuOpen && (
                <div className="chat-item-menu chat-title-menu" ref={titleMenuRef} onClick={(event) => event.stopPropagation()}>
                  <button
                    type="button"
                    className="chat-item-menu-option"
                    onClick={() => {
                      renameProject(activeProject);
                      setIsTitleMenuOpen(false);
                    }}
                  >
                    <img src={editIcon} alt="" className="icon-adaptive" />
                    <span>Rename</span>
                  </button>
                  <button
                    type="button"
                    className="chat-item-menu-option delete"
                    onClick={() => deleteProject(activeProject.id)}
                  >
                    <img src={deleteIcon} alt="" />
                    <span>Delete</span>
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="chat-title-dropdown" onClick={() => currentChatId && setIsTitleMenuOpen((open) => !open)}>
              <span className="chat-title-text">{currentChatTitle}</span>
              {currentChatId && (
                <span className="dropdown-icon" aria-hidden="true">
                  <svg width="10" height="6" viewBox="0 0 10 6" fill="none">
                    <path d="M1 1L5 5L9 1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </span>
              )}
              {isTitleMenuOpen && currentChatId && (
                <div className="chat-item-menu chat-title-menu" ref={titleMenuRef} onClick={(event) => event.stopPropagation()}>
                  <button
                    type="button"
                    className="chat-item-menu-option"
                    onClick={() => {
                      const chat = chats.find(c => c.id === currentChatId);
                      if (chat) renameChat(chat);
                      setIsTitleMenuOpen(false);
                    }}
                  >
                    <img src={editIcon} alt="" className="icon-adaptive" />
                    <span>Rename</span>
                  </button>
                  <button
                    type="button"
                    className="chat-item-menu-option delete"
                    onClick={() => deleteChat(currentChatId)}
                  >
                    <img src={deleteIcon} alt="" />
                    <span>Delete</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {isProjectView && activeProject ? (
          <div className="chat-project-view">
            <div className="chat-project-input-row">
              <div className="chat-input-wrapper">
                <textarea
                  ref={textareaRef}
                  placeholder={`New chat in ${activeProject.name}`}
                  value={input}
                  onChange={e => setInput(e.target.value)}
                  onKeyDown={handleKeyDown}
                  style={{
                    minHeight: '44px',
                    padding: '12px 16px',
                    fontSize: '15px',
                    resize: 'none',
                    overflowY: 'hidden'
                  }}
                  rows={1}
                />
                <button className="chat-send-btn" onClick={() => handleSend(input)} aria-label="Send message">
                  <span className="material-symbols-outlined">arrow_upward</span>
                </button>
              </div>
            </div>

            <div className="chat-project-list">
              {activeProjectChats.length === 0 ? (
                <div className="chat-project-empty">No chats in this project yet.</div>
              ) : (
                activeProjectChats.map(chat => (
                  <div key={chat.id} className="chat-project-list-item" onClick={() => openChat(chat)}>
                    <div className="chat-project-list-main">
                      <div className="chat-project-list-title">{chat.title}</div>
                      <div className="chat-project-list-snippet">{ASSISTANT_MODE_LABELS[chat.mode]}</div>
                    </div>
                    <div className="chat-project-list-date">{formatChatDate(chat.updatedAt)}</div>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : isEmptyChat ? (
          <div className="chat-empty-state">
            <div className="chat-empty-heading">
              <img src={logo} alt="" className="chat-empty-logo" />
              <p className="chat-empty-quote">{welcomeQuote}</p>
            </div>
            {chatInputBox}
          </div>
        ) : (
          <>
            <div className="chat-messages-container">
              <div className="chat-messages-pad">
                {renderMessages()}
                {streamingReply !== null && (
                  <div className="chat-msg-row conversant">
                    <div className="chat-bubble-inner conversant">
                      <ReactMarkdown remarkPlugins={MARKDOWN_REMARK_PLUGINS} rehypePlugins={MARKDOWN_REHYPE_PLUGINS} components={MARKDOWN_COMPONENTS}>
                        {streamingReply}
                      </ReactMarkdown>
                    </div>
                  </div>
                )}
                {approvals.map((request) => request.kind === "action" ? (
                  <ApprovalCard
                    key={request.id}
                    request={request}
                    title={request.alwaysOn ? "Approval needed (always asked)" : "Approval needed"}
                    onDecide={(decision) => currentChatId && answerApproval(currentChatId, request.id, decision)}
                  />
                ) : (
                  <TakeoverCard
                    key={request.id}
                    request={request}
                    onDone={() => currentChatId && finishTakeover(currentChatId, request.id)}
                    onShowTab={currentChatId ? () => showAgentTab(currentChatId) : undefined}
                  />
                ))}
                {chatApproval && chatApproval.sessionId === currentChatId && (
                  <ApprovalCard request={chatApproval.request} title="Share this page with the chat?" onDecide={answerChatApproval} />
                )}
                {isLoading && <div className="chat-msg-row conversant"><div className="chat-bubble-inner conversant">{loadingText}</div></div>}
                <div ref={messagesEndRef} />
              </div>
            </div>

            <div className="chat-input-area">
              {chatInputBox}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
