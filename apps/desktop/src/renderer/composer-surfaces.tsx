// Presentational pieces of the composer: the three palettes, attachment
// chips and the mic/send discs. State stays in the
// composer hooks; these only paint what they are handed.
import type { RefObject } from 'react';
import React from 'react';
import { composerAttachmentSource } from './attachment-menu';
import { AttachmentCard, composerCardKind, composerCardMeta } from './attachment-card';
import { useAttachmentContextMenu, type AttachmentOpenFile } from './attachment-context-menu';
import { CapabilityIcon } from './CapabilityIcon';
import type { FileMatch } from '../shared/file-match';
import type { MentionItem } from './composer-mention-rows';
import type { SkillMentionResult } from './composer-skill-mentions';
import type { SlashPaletteRow } from './use-composer-palettes';
import { readParkedPayload } from './composer-draft';
import { attachmentUnread, type ComposerAttachment } from './composer-support';
import { ComposerPalette } from './ComposerPalette';
import { t } from './i18n';
import { attachmentSummary, textWithoutAttachmentTokens } from './message-attachment-summary';
import { MxIcon } from './MxIcon';
import { desktopSlashCommandDescription } from './slash-commands';
import { oneLine } from './text-format';
import { emptyStateHost } from './empty-state-host';

export { composerPlaceholder, DictationButton, DictationDiscard, SendButton } from './composer-controls';

type Anchor = RefObject<HTMLFormElement | null>;
type Panel = RefObject<HTMLDivElement | null>;

/** A message's first non-empty line. */
function firstLinePreview(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) || '[Attachment]'
  );
}

function preventFocusSteal(event: React.MouseEvent) {
  event.preventDefault();
}

export function MessageSelectorPalette({
  anchor,
  panel,
  messages,
  index,
  setIndex,
  onSelect,
}: {
  anchor: Anchor;
  panel: Panel;
  messages: Array<{ id: string; text: string }>;
  index: number;
  setIndex: (index: number) => void;
  onSelect: (id: string) => void;
}) {
  return (
    <ComposerPalette
      anchor={anchor}
      panel={panel}
      id="composer-message-selector"
      className="message-selector"
      label={t('Previous messages')}
    >
      <header>
        <span>{t('Jump back to a message')}</span>
      </header>
      {messages.map((message, rowIndex) => (
        <button
          type="button"
          role="option"
          aria-selected={rowIndex === index}
          key={message.id}
          id={`composer-message-option-${rowIndex}`}
          title={message.text}
          onMouseDown={preventFocusSteal}
          onMouseEnter={() => setIndex(rowIndex)}
          onClick={() => onSelect(message.id)}
        >
          {attachmentSummary(message.text) && (
            <small className="message-applied-skill">{attachmentSummary(message.text)}</small>
          )}
          <span>{oneLine(firstLinePreview(textWithoutAttachmentTokens(message.text)), 90)}</span>
        </button>
      ))}
    </ComposerPalette>
  );
}

export function SlashPalette({
  anchor,
  panel,
  rows,
  index,
  setIndex,
  onSelect,
  onSelectSkill,
}: {
  anchor: Anchor;
  panel: Panel;
  /** Built-in commands and matching custom skills, in display order. */
  rows: ReadonlyArray<SlashPaletteRow>;
  index: number;
  setIndex: (index: number) => void;
  onSelect: (usage: string) => void;
  /** A custom skill row: completes the draft to `$name `. */
  onSelectSkill: (name: string) => void;
}) {
  return (
    <ComposerPalette anchor={anchor} panel={panel} id="composer-slash-palette" label={t('Slash commands')}>
      <header>
        <span>{t('Commands')}</span>
      </header>
      {rows.map((row, rowIndex) =>
        row.kind === 'command' ? (
          <button
            type="button"
            role="option"
            aria-selected={rowIndex === index}
            key={row.command.name}
            id={`composer-slash-option-${rowIndex}`}
            onMouseDown={preventFocusSteal}
            onMouseEnter={() => setIndex(rowIndex)}
            onClick={() => onSelect(row.command.usage)}
          >
            <code>{row.command.usage}</code>
            <span>{desktopSlashCommandDescription(row.command)}</span>
          </button>
        ) : (
          <button
            type="button"
            role="option"
            aria-selected={rowIndex === index}
            key={`skill:${row.skill.name}`}
            id={`composer-slash-option-${rowIndex}`}
            className="composer-slash-skill"
            data-skill={row.skill.name}
            title={row.skill.description ? `$${row.skill.name} — ${row.skill.description}` : `$${row.skill.name}`}
            onMouseDown={preventFocusSteal}
            onMouseEnter={() => setIndex(rowIndex)}
            onClick={() => onSelectSkill(row.skill.name)}
          >
            <code>/{row.skill.name}</code>
            <span className="composer-slash-skill-description">{row.skill.description}</span>
            <span className="composer-slash-skill-tag">
              <CapabilityIcon name="skill" size={12} />
              {t('Skill')}
            </span>
          </button>
        )
      )}
    </ComposerPalette>
  );
}

function splitMentionPath(path: string): { directory: string; filename: string } {
  // Folder rows end in `/`; the folder's own name is the bold part.
  const separator = path.lastIndexOf('/', path.length - 2);
  if (separator < 0) return { directory: '', filename: path };
  return { directory: path.slice(0, separator + 1), filename: path.slice(separator + 1) };
}

/** `text` is `path.slice(offset, offset + text.length)`; the part inside the
 *  matched range is drawn in accent ink. */
function highlightedPathText(text: string, offset: number, match: FileMatch | null): React.ReactNode {
  const start = match ? Math.max(match.start - offset, 0) : 0;
  const end = match ? Math.min(match.end - offset, text.length) : 0;
  if (end <= start) return text;
  return (
    <>
      {text.slice(0, start)}
      <b>{text.slice(start, end)}</b>
      {text.slice(end)}
    </>
  );
}

export function MentionPalette({
  anchor,
  panel,
  items,
  loading,
  index,
  setIndex,
  onSelect,
}: {
  anchor: Anchor;
  panel: Panel;
  /** Recent rows first, then project search results. */
  items: MentionItem[];
  loading: boolean;
  index: number;
  setIndex: (index: number) => void;
  onSelect: (path: string) => void;
}) {
  // Recent rows come first; without any, the list keeps its single "Files" group.
  const recentCount = items.filter((item) => item.group === 'recent').length;
  return (
    <ComposerPalette
      anchor={anchor}
      panel={panel}
      id="composer-mention-palette"
      className="mention-palette"
      label={t('Project files')}
    >
      <header>
        <MxIcon name={recentCount ? 'clock' : 'open-file'} size={14} />
        <span>{recentCount ? t('Recent work') : t('Files')}</span>
      </header>
      {items.map((item, rowIndex) => {
        const { path } = item;
        const { directory, filename } = splitMentionPath(path);
        return (
          <React.Fragment key={path}>
            {recentCount > 0 && rowIndex === recentCount && (
              <header>
                <MxIcon name="folder" size={14} />
                <span>{t('Project')}</span>
              </header>
            )}
            <button
              type="button"
              role="option"
              aria-selected={rowIndex === index}
              className={item.source ? 'mention-recent' : undefined}
              id={`composer-mention-option-${rowIndex}`}
              title={path}
              onMouseDown={preventFocusSteal}
              onMouseEnter={() => setIndex(rowIndex)}
              onClick={() => onSelect(path)}
            >
              <MxIcon name={path.endsWith('/') ? 'folder' : 'open-file'} size={14} />
              <span className="mention-path">
                <span>{highlightedPathText(directory, 0, item.match)}</span>
                <strong>{highlightedPathText(filename, directory.length, item.match)}</strong>
              </span>
              {item.source && (
                <small className="mention-chip">{item.source === 'changed' ? t('Changed') : t('Mentioned')}</small>
              )}
            </button>
          </React.Fragment>
        );
      })}
      {items.length === 0 && (
        <p className="mx-empty-state" ref={emptyStateHost} role="status">
          {loading ? t('Searching project files…') : t('No matching files.')}
        </p>
      )}
    </ComposerPalette>
  );
}

/** `$` palette, built like the `@` file palette: the user's enabled custom
 *  skills. Built-ins are recognised when typed in full but not listed. */
export function SkillMentionPalette({
  anchor,
  panel,
  results,
  available,
  query,
  index,
  setIndex,
  onSelect,
  onOpenSkillSettings,
}: {
  anchor: Anchor;
  panel: Panel;
  results: SkillMentionResult[];
  /** Whether the user has any enabled custom skill at all. */
  available: boolean;
  query: string;
  index: number;
  setIndex: (index: number) => void;
  onSelect: (name: string) => void;
  /** Settings › Skills, the same destination as the + menu's manage entry. */
  onOpenSkillSettings: () => void;
}) {
  return (
    <ComposerPalette
      anchor={anchor}
      panel={panel}
      id="composer-skill-mention-palette"
      className="mention-palette skill-mention-palette"
      label={t('Skills')}
    >
      <header>
        <CapabilityIcon name="skill" size={14} />
        <span>{t('Skills')}</span>
      </header>
      {results.map(({ skill, start }, rowIndex) => (
        <button
          type="button"
          role="option"
          aria-selected={rowIndex === index}
          key={skill.name}
          id={`composer-skill-mention-option-${rowIndex}`}
          title={skill.description ? `$${skill.name} — ${skill.description}` : `$${skill.name}`}
          onMouseDown={preventFocusSteal}
          onMouseEnter={() => setIndex(rowIndex)}
          onClick={() => onSelect(skill.name)}
        >
          <CapabilityIcon name={skill.name} size={14} />
          <span className="skill-mention-name">
            <span className="skill-mention-sigil">$</span>
            {skill.name.slice(0, start)}
            {query ? <b>{skill.name.slice(start, start + query.length)}</b> : null}
            {skill.name.slice(start + query.length)}
          </span>
          <span className="skill-mention-description">{skill.description}</span>
        </button>
      ))}
      {results.length === 0 && available && (
        <p className="mx-empty-state" ref={emptyStateHost} role="status">
          {t('No matching skills.')}
        </p>
      )}
      {!available && (
        <p className="mx-empty-state" ref={emptyStateHost} role="status">
          {/* One line: the settings link reads inline after the note. */}
          <span>
            {t('No skills are on.')}{' '}
            <button
              type="button"
              className="skill-mention-settings"
              onMouseDown={preventFocusSteal}
              onClick={onOpenSkillSettings}
            >
              {t('Open skill settings')}
            </button>
          </span>
        </p>
      )}
    </ComposerPalette>
  );
}

export function AttachmentChips({
  attachments,
  onRemove,
  onEdit,
  onError,
  onOpenFile,
}: {
  /** Same editor-pane opener the transcript's file links use. */
  onOpenFile?: AttachmentOpenFile;
  attachments: ComposerAttachment[];
  onRemove: (attachment: ComposerAttachment) => void;
  /** Opens the editor for a folded paste chip. */
  onEdit: (attachment: ComposerAttachment) => void;
  onError: (message: string) => void;
}) {
  const { menuProps, menuElement, pressed } = useAttachmentContextMenu(onOpenFile);
  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: the chip list container keeps its tag; the label names the attachments
    <div className="composer-attachments" aria-label={t('Attachments')}>
      {menuElement}
      {attachments.map((attachment) => {
        const editable = attachment.kind === 'text' && attachment.source === 'paste';
        const image = attachment.kind === 'image';
        // A paste is edited by a press, and one that is lost has nothing to open.
        const opens = !editable && !attachment.parked?.lost;
        // A chip whose payload is still being read back draws the card it drew before; what needs its bytes reads them.
        const preview = attachment.parked?.preview;
        const unread = attachmentUnread(attachment);
        const readBack = async (): Promise<ComposerAttachment> =>
          unread && attachment.parked
            ? { ...attachment, data: await readParkedPayload(attachment.parked.id) }
            : attachment;
        const readFailed = () =>
          onError(t('{{name}} could not be read back. Remove it and attach it again.', { name: attachment.name }));
        let imageUrl: string | undefined;
        if (image) imageUrl = unread ? preview?.imageUrl : `data:${attachment.mimeType};base64,${attachment.data}`;
        const open = (event: React.MouseEvent<HTMLElement>) => {
          onError('');
          const openSource = pressed(event);
          if (!unread) openSource(composerAttachmentSource(attachment));
          else readBack().then((held) => openSource(composerAttachmentSource(held)), readFailed);
        };
        return (
          <AttachmentCard
            key={attachment.id}
            kind={composerCardKind(attachment)}
            name={attachment.name}
            mimeType={attachment.mimeType}
            imageUrl={imageUrl}
            imageDraggable={unread ? false : undefined}
            content={image || unread ? undefined : attachment.data}
            code={unread ? preview?.code : undefined}
            minimap={unread ? preview?.minimap : undefined}
            pageUrl={preview?.pageUrl}
            contentDigest={
              !unread && attachment.contentDigest?.of === attachment.data ? attachment.contentDigest.sha256 : undefined
            }
            meta={unread ? preview?.meta : composerCardMeta(attachment)}
            problem={attachment.parked?.lost ? t('Could not be read') : undefined}
            menu={
              unread
                ? menuProps(composerAttachmentSource({ ...attachment, data: ' ' }), {
                    load: () => readBack().then(composerAttachmentSource),
                    opens,
                  })
                : menuProps(composerAttachmentSource(attachment), { opens })
            }
            onOpen={opens ? open : undefined}
            onEdit={editable ? () => onEdit(attachment) : undefined}
            onRemove={() => onRemove(attachment)}
          />
        );
      })}
    </div>
  );
}
