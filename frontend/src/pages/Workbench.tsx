import { useParams } from "react-router-dom";
import { ConversationWorkspace } from "@/components/workbench/ConversationWorkspace";

export default function Workbench() {
  const { projectId } = useParams();
  return (
    <div className="workbench-page">
      <ConversationWorkspace key={projectId} projectId={projectId!} />
    </div>
  );
}
