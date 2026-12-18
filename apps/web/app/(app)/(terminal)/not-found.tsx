import { NotFound } from "@/components/app/NotFound";
import { SiteFrame } from "@/components/app/SiteFrame";

/** No such challenge: there is nothing for a terminal to show. */
export default function ChallengeNotFound() {
  return (
    <SiteFrame>
      <NotFound />
    </SiteFrame>
  );
}
