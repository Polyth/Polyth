// What "keep apart" promises on this server, for the add-user wizard and a
// person's limits page. A server that runs separated people in a file sandbox
// says so (`SystemInfoDto.peopleSeparation`); until it has answered, and on
// any other server, the hint keeps the narrower promise.
import { useEffect, useState } from "react";
import { api } from "@polyth/session/web-api";
import { tr } from "../../i18n/index.ts";

export function useSeparatedHint(): string {
  const [files, setFiles] = useState(false);
  useEffect(() => {
    let live = true;
    void api.systemInfo().then((info) => { if (live) setFiles(info.peopleSeparation === "files"); }).catch(() => {});
    return () => { live = false; };
  }, []);
  return tr(files ? "settings.users.separatedHintFiles" : "settings.users.separatedHint");
}
