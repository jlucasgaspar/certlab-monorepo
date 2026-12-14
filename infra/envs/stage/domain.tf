# The public zone of stage.certlab.app (LAB-37, step 1). The root zone certlab.app stays on
# Cloudflare, and the maintainer delegates stage to the name servers in the output
# stage_zone_name_servers. The sequence is in docs/stage-api-deploy.md#domain-sequence.

resource "aws_route53_zone" "stage" {
  name    = "stage.certlab.app"
  comment = "Public zone of the Certlab stage environment, delegated from certlab.app on Cloudflare."

  lifecycle {
    # A new zone gets new name servers, which breaks the delegation on Cloudflare. CI cannot
    # delete the zone anyway (no route53:DeleteHostedZone).
    prevent_destroy = true
  }
}
