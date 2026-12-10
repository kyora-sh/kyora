/**
 * An archive name Windows' tar would rewrite rather than refuse: it strips a leading / or drive (the Linux agent
 * refuses those), turns a character no Windows name may hold into `_`, or a `\` into a separator, which could land
 * on another file.
 */
function unsafeName(name: string): boolean {
  return name.startsWith("/") || name.split("/").includes("..") || /[\\:*?"<>|\u0000-\u001f]/.test(name)
}

/**
 * Reads an archive's names one by one and says why Windows can't take one, or null. Windows names ignore case and
 * trailing dots and spaces: a second spelling of one path would replace the first file without a word, and so would
 * a directory spelled like a file. Two spellings of a directory that only its files name are one directory there.
 */
export class WindowsNames {
  /** by the path as Windows compares it, the spelling it came with: every entry, the files, the directories above entries */
  private readonly entries = new Map<string, string>()
  private readonly files = new Map<string, string>()
  private readonly parents = new Map<string, string>()

  fault(name: string, directory: boolean): string | null {
    if (unsafeName(name)) return `${name.slice(0, 256)} is absolute, holds .. or a character no Windows name may hold`
    const twin = (seen: string | undefined, path: string) => (seen === undefined || seen === path ? null : `${name.slice(0, 256)} and ${seen.slice(0, 256)} are one name on Windows`)
    const parts = name.split("/").filter((part) => part !== "" && part !== ".")
    let path = ""
    let key = ""
    for (const [index, part] of parts.entries()) {
      path += `${index ? "/" : ""}${part}`
      key += `${index ? "/" : ""}${part.replace(/[. ]+$/, "").toLowerCase()}`
      if (index === parts.length - 1) break
      const fault = twin(this.files.get(key), path)
      if (fault) return fault
      if (!this.parents.has(key)) this.parents.set(key, path)
    }
    const fault = twin(this.entries.get(key), path) ?? (directory ? null : twin(this.parents.get(key), path))
    if (fault) return fault
    this.entries.set(key, path)
    if (!directory) this.files.set(key, path)
    return null
  }
}
