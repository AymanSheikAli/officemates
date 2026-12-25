// A file an agent shared. Text is shown as text: nothing in it runs or loads.

import { useEffect, useState } from 'preact/hooks'
import { useCtl, useOffice } from '../app/context'
import type { ArtifactResponse } from '../net/api'
import { CopyButton } from '../ui/Copy'
import { Dialog } from '../ui/Dialog'
import { fileSize, fullTime } from '../ui/format'
import { Icon } from '../ui/icons'
import { Markdown } from './chat/Markdown'

export function FileDialog(props: { name: string; version: number; onClose(): void }) {
  const ctl = useCtl()
  const [version, setVersion] = useState(props.version)
  const [file, setFile] = useState<ArtifactResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const versions = useOffice((s) => s.artifacts.filter((a) => a.name === props.name).map((a) => a.version))
  const by = useOffice((s) =>
    file?.artifact.by.kind === 'agent' ? s.agents.get(file.artifact.by.agentId)?.name : undefined,
  )
  useEffect(() => {
    let stale = false
    setFile(null)
    setError(null)
    void ctl.api.artifact(props.name, version).then((r) => {
      if (stale) return
      if (r.ok && r.data) setFile(r.data)
      else setError(r.error ?? 'The file could not be loaded.')
    })
    return () => {
      stale = true
    }
  }, [ctl, props.name, version])
  const save = () => {
    if (!file) return
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([file.content], { type: 'application/octet-stream' }))
    a.download = file.artifact.name
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 2000)
  }
  const isMarkdown = file?.artifact.mime === 'text/markdown' || props.name.endsWith('.md')
  return (
    <Dialog title={props.name} wide onClose={props.onClose}>
      <div class="file-head">
        <p>
          {file
            ? `${by ? `Shared by ${by}, ` : ''}${fullTime(file.artifact.createdAt)}, ${fileSize(file.artifact.size)}`
            : ' '}
        </p>
        {versions.length > 1 ? (
          <select
            class="input"
            aria-label="Version"
            value={String(version)}
            onChange={(e) => setVersion(Number(e.currentTarget.value))}
          >
            {versions
              .sort((a, b) => b - a)
              .map((v) => (
                <option key={v} value={String(v)}>
                  Version {v}
                </option>
              ))}
          </select>
        ) : null}
        {file ? <CopyButton text={file.content} /> : null}
        {file ? (
          <button type="button" class="btn small" onClick={save}>
            <Icon.download />
            Download
          </button>
        ) : null}
      </div>
      {file?.artifact.note ? <p class="help">{file.artifact.note}</p> : null}
      {error ? (
        <p class="problem" role="alert">
          {error}
        </p>
      ) : !file ? (
        <p class="help">Loading…</p>
      ) : isMarkdown ? (
        <div class="file-text">
          <Markdown text={file.content} />
        </div>
      ) : (
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a box that scrolls has to be reachable with the keyboard
        <pre class="file-text" tabIndex={0}>
          {file.content}
        </pre>
      )}
    </Dialog>
  )
}
