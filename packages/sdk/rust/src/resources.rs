use crate::{CallOptions, Client, Error, Input, Result, wire::*};

#[derive(Debug)]
pub struct Ports<'a>(&'a Client);
#[derive(Debug)]
pub struct Domains<'a>(&'a Client);
#[derive(Debug)]
pub struct Pages<'a>(&'a Client);
#[derive(Debug)]
pub struct Tokens<'a>(&'a Client);
#[derive(Debug)]
pub struct Networks<'a>(&'a Client);
#[derive(Debug)]
pub struct Secrets<'a>(&'a Client);

impl Client {
    pub fn ports(&self) -> Ports<'_> {
        Ports(self)
    }
    pub fn domains(&self) -> Domains<'_> {
        Domains(self)
    }
    pub fn pages(&self) -> Pages<'_> {
        Pages(self)
    }
    pub fn tokens(&self) -> Tokens<'_> {
        Tokens(self)
    }
    pub fn networks(&self) -> Networks<'_> {
        Networks(self)
    }
    pub fn secrets(&self) -> Secrets<'_> {
        Secrets(self)
    }
}

impl Ports<'_> {
    pub async fn expose(
        &self,
        sandbox: &str,
        request: ExposePortRequest,
        call: CallOptions,
    ) -> Result<Port> {
        self.0
            .json("exposePort", Input::id(sandbox).json(request)?, call)
            .await
    }
    pub async fn list(&self, sandbox: &str, call: CallOptions) -> Result<Vec<Port>> {
        Ok(self
            .0
            .json::<PortList>("listSandboxPorts", Input::id(sandbox), call)
            .await?
            .ports)
    }
    pub async fn held(&self, call: CallOptions) -> Result<Vec<PortWithSandbox>> {
        Ok(self
            .0
            .json::<HeldPortList>("listPorts", Input::default(), call)
            .await?
            .ports)
    }
    pub async fn unexpose(&self, sandbox: &str, label: &str, call: CallOptions) -> Result<()> {
        self.0
            .void(
                "unexposePort",
                Input::id(sandbox).path("label", label),
                call,
            )
            .await
    }
    pub async fn release(&self, label: &str, call: CallOptions) -> Result<()> {
        self.0
            .void("deletePort", Input::default().path("label", label), call)
            .await
    }
    pub async fn login(
        &self,
        sandbox: &str,
        label: &str,
        call: CallOptions,
    ) -> Result<LoginResponse> {
        self.0
            .json(
                "createPortLogin",
                Input::id(sandbox).path("label", label),
                call,
            )
            .await
    }
}

impl Domains<'_> {
    pub async fn create(&self, request: CreateDomainRequest, call: CallOptions) -> Result<Domain> {
        if request.label.is_some() == request.page.is_some() {
            return Err(Error::caller("provide exactly one of label and page"));
        }
        self.0
            .json("createDomain", Input::default().json(request)?, call)
            .await
    }
    pub async fn list(&self, call: CallOptions) -> Result<Vec<Domain>> {
        Ok(self
            .0
            .json::<DomainList>("listDomains", Input::default(), call)
            .await?
            .domains)
    }
    pub async fn get(&self, hostname: &str, call: CallOptions) -> Result<Domain> {
        self.0
            .json(
                "getDomain",
                Input::default().path("hostname", hostname),
                call,
            )
            .await
    }
    pub async fn delete(&self, hostname: &str, call: CallOptions) -> Result<bool> {
        self.0
            .deleted(
                "deleteDomain",
                Input::default().path("hostname", hostname),
                call,
            )
            .await
    }
}

impl Pages<'_> {
    pub async fn publish(&self, request: PublishPageRequest, call: CallOptions) -> Result<Page> {
        self.0
            .json("publishPage", Input::default().json(request)?, call)
            .await
    }
    pub async fn list(&self, call: CallOptions) -> Result<Vec<Page>> {
        Ok(self
            .0
            .json::<PageList>("listPages", Input::default(), call)
            .await?
            .pages)
    }
    pub async fn get(&self, name: &str, call: CallOptions) -> Result<Page> {
        self.0
            .json("getPage", Input::default().path("name", name), call)
            .await
    }
    pub async fn delete(&self, name: &str, call: CallOptions) -> Result<bool> {
        self.0
            .deleted("deletePage", Input::default().path("name", name), call)
            .await
    }
    pub async fn login(&self, name: &str, call: CallOptions) -> Result<LoginResponse> {
        self.0
            .json("createPageLogin", Input::default().path("name", name), call)
            .await
    }
}

#[derive(Debug, Default)]
pub struct Scope {
    pub org: Option<String>,
    pub call: CallOptions,
}

impl Scope {
    fn organization(&self) -> Result<Option<&str>> {
        match self.org.as_deref() {
            Some("") => Err(Error::caller("organization cannot be empty")),
            org => Ok(org),
        }
    }
}

impl Tokens<'_> {
    pub async fn list(&self, scope: Scope) -> Result<Vec<Token>> {
        let (op, input) = match scope.organization()? {
            Some(org) => ("listOrgTokens", Input::default().path("org", org)),
            None => ("listTokens", Input::default()),
        };
        Ok(self
            .0
            .json::<TokenList>(op, input, scope.call)
            .await?
            .tokens)
    }
    pub async fn create(
        &self,
        request: CreateTokenRequest,
        scope: Scope,
    ) -> Result<CreateTokenResponse> {
        let input = Input::default().json(request)?;
        let (op, input) = match scope.organization()? {
            Some(org) => ("createOrgToken", input.path("org", org)),
            None => ("createToken", input),
        };
        self.0.json(op, input, scope.call).await
    }
    pub async fn delete(&self, id: &str, scope: Scope) -> Result<()> {
        let (op, input) = match scope.organization()? {
            Some(org) => ("deleteOrgToken", Input::id(id).path("org", org)),
            None => ("deleteToken", Input::id(id)),
        };
        self.0.void(op, input, scope.call).await
    }
}

impl Networks<'_> {
    pub async fn create(
        &self,
        request: CreateNetworkRequest,
        call: CallOptions,
    ) -> Result<Network> {
        self.0
            .json("createNetwork", Input::default().json(request)?, call)
            .await
    }
    pub async fn list(&self, call: CallOptions) -> Result<Vec<Network>> {
        Ok(self
            .0
            .json::<NetworkList>("listNetworks", Input::default(), call)
            .await?
            .networks)
    }
    pub async fn get(&self, id: &str, call: CallOptions) -> Result<Network> {
        self.0.json("getNetwork", Input::id(id), call).await
    }
    pub async fn delete(&self, id: &str, call: CallOptions) -> Result<()> {
        self.0.void("deleteNetwork", Input::id(id), call).await
    }
}

impl Secrets<'_> {
    pub async fn list(&self, call: CallOptions) -> Result<Vec<Secret>> {
        Ok(self
            .0
            .json::<SecretList>("listSecrets", Input::default(), call)
            .await?
            .secrets)
    }
    pub async fn get(&self, id: &str, call: CallOptions) -> Result<Secret> {
        self.0.json("getSecret", Input::id(id), call).await
    }
    pub async fn create(&self, request: CreateSecretRequest, call: CallOptions) -> Result<Secret> {
        self.0
            .json("createSecret", Input::default().json(request)?, call)
            .await
    }
    pub async fn rotate(
        &self,
        id: &str,
        request: RotateSecretRequest,
        call: CallOptions,
    ) -> Result<Secret> {
        self.0
            .json("rotateSecret", Input::id(id).json(request)?, call)
            .await
    }
    pub async fn delete(&self, id: &str, call: CallOptions) -> Result<()> {
        self.0.void("deleteSecret", Input::id(id), call).await
    }
    pub async fn create_binding(
        &self,
        id: &str,
        request: CreateSecretBindingRequest,
        call: CallOptions,
    ) -> Result<SecretBinding> {
        self.0
            .json("createSecretBinding", Input::id(id).json(request)?, call)
            .await
    }
    pub async fn update_binding(
        &self,
        id: &str,
        binding: &str,
        change: UpdateSecretGrantRequest,
        call: CallOptions,
    ) -> Result<SecretBinding> {
        self.0
            .json(
                "updateSecretBinding",
                Input::id(id).path("binding", binding).json(change)?,
                call,
            )
            .await
    }
    pub async fn delete_binding(&self, id: &str, binding: &str, call: CallOptions) -> Result<()> {
        self.0
            .void(
                "deleteSecretBinding",
                Input::id(id).path("binding", binding),
                call,
            )
            .await
    }
    pub async fn create_delivery(
        &self,
        id: &str,
        request: CreateSecretDeliveryRequest,
        call: CallOptions,
    ) -> Result<SecretDelivery> {
        self.0
            .json("createSecretDelivery", Input::id(id).json(request)?, call)
            .await
    }
    pub async fn update_delivery(
        &self,
        id: &str,
        delivery: &str,
        change: UpdateSecretGrantRequest,
        call: CallOptions,
    ) -> Result<SecretDelivery> {
        self.0
            .json(
                "updateSecretDelivery",
                Input::id(id).path("delivery", delivery).json(change)?,
                call,
            )
            .await
    }
    pub async fn delete_delivery(&self, id: &str, delivery: &str, call: CallOptions) -> Result<()> {
        self.0
            .void(
                "deleteSecretDelivery",
                Input::id(id).path("delivery", delivery),
                call,
            )
            .await
    }
}
