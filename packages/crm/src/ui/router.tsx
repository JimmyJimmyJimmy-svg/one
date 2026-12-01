/** Module-relative path -> page. FROZEN map; page bodies live in ./pages/*. */
import { Button, NotFoundState } from "@one/ui";
import type { PageProps } from "./types.ts";
import { BoardPage, DealNewPage, DealPage, PipelineSettingsPage } from "./pages/pipeline.tsx";
import { CompaniesPage, CompanyNewPage, CompanyPage, ContactNewPage, ContactPage, ContactsPage, ImportPage } from "./pages/people.tsx";
import { ReportsPage, TasksPage } from "./pages/work.tsx";
import { AgreementPage, AgreementsPage, SequencePage, SequencesPage, TemplatePage, TemplatesPage } from "./pages/outreach.tsx";
import { InboxPage, ThreadPage } from "./pages/inbox.tsx";
import { AutomationPage, AutomationsPage } from "./pages/automations.tsx";
import { OfflinePage } from "./pages/offline.tsx";

export async function Router(props: PageProps) {
  const [a, b] = props.path;
  switch (a) {
    case undefined: case "": return <BoardPage {...props} />;
    case "pipelines": return <PipelineSettingsPage {...props} />;
    case "deals": return b === "new" ? <DealNewPage {...props} /> : b ? <DealPage {...props} /> : <BoardPage {...props} />;
    case "contacts": return b === "new" ? <ContactNewPage {...props} /> : b ? <ContactPage {...props} /> : <ContactsPage {...props} />;
    case "companies": return b === "new" ? <CompanyNewPage {...props} /> : b ? <CompanyPage {...props} /> : <CompaniesPage {...props} />;
    case "import": return <ImportPage {...props} />;
    case "tasks": return <TasksPage {...props} />;
    case "reports": return <ReportsPage {...props} />;
    case "inbox": return b ? <ThreadPage {...props} /> : <InboxPage {...props} />;
    case "sequences": return b ? <SequencePage {...props} /> : <SequencesPage {...props} />;
    case "templates": return b ? <TemplatePage {...props} /> : <TemplatesPage {...props} />;
    case "agreements": return b ? <AgreementPage {...props} /> : <AgreementsPage {...props} />;
    case "offline": return <OfflinePage {...props} />;
    case "automations": return b ? <AutomationPage {...props} /> : <AutomationsPage {...props} />;
    default: return <NotFoundState as="h3" icon="circle-help" title="Page not found" description="This CRM page doesn't exist."
      action={<Button href={props.ctx.href()} icon="arrow-left">Go to Pipeline</Button>} />;
  }
}
