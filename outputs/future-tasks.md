# Future Tasks

- [ ] Connect an SMS-capable phone number to the system.
- [ ] Build a backend webhook to receive incoming messages.
- [ ] Decide how to connect the existing number, or use a number from an SMS provider.
- [ ] Add an AI filter that checks each message against the request criteria before adding it to the queue.
- [ ] Define which messages should count as requests and which should be ignored.
- [ ] Store qualifying messages as requests in the queue.
- [ ] Process queued requests one at a time in the second section.
- [ ] Derive request context from each message, including who sent it and what they are requesting.
- [ ] Identify gate pass requests to leave.
- [ ] Configure the assigned warden phone number and send it a notification with the request details.
- [ ] Build the warden approval step.
- [ ] After approval, generate a gate pass with the student's details and approved request information.
- [ ] Send the approved gate pass to the student by message.
- [ ] Connect the webpage to the backend so the queue, request details, warden notification, and pass status update as requests progress.
