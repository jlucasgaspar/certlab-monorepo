# apps/api/src/infrastructure/aws/

Reads of SSM `SecureString` parameters at cold start. Values are never logged; an error names the setting only ([docs/stage-api-deploy.md](../../../../../docs/stage-api-deploy.md#auth-settings-and-secret-phase-14)).
